import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  ensureAgentSessionSchema,
  PgAgentSessionStore,
  type Queryable,
  type WithTransaction,
} from '../../packages/@openmaic/storage/src/agent-session/pg';

const contractUrl = process.env.PG_CONTRACT_URL;
const TEST_SCHEMA = `openmaic_capacity_${process.pid}`;

function transactionFor(pool: Pool): WithTransaction {
  return async (body) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await body(client as Queryable);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
}

/**
 * The cluster-capacity contract behind the queue-wait signal (#2557): each
 * runner replica's heartbeat speaks for its own slots in the shared store,
 * the queue-wait reader sums every live non-draining replica, and a replica
 * that stopped speaking (crashed, TTL expired) or handed off (draining)
 * counts for nothing — exactly as its leases and sessions become claimable
 * again.
 */
describe.skipIf(!contractUrl)('runner capacity words in PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  let store: PgAgentSessionStore;

  beforeAll(async () => {
    // Parallel contract suites must not truncate or claim each other's sessions.
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    pool = new Pool({ connectionString: contractUrl, options: `-c search_path=${TEST_SCHEMA}` });
    await ensureAgentSessionSchema(pool as Queryable);
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE agent_runner_workers, agent_sessions CASCADE`);
    store = new PgAgentSessionStore(pool as Queryable, { withTransaction: transactionFor(pool) });
  });

  afterAll(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  it('sums the slots of every live non-draining replica', async () => {
    await store.heartbeatWorker({
      workerId: 'w-a',
      maxConcurrent: 2,
      activeCount: 2,
      draining: false,
      claimProtocol: 1,
      at: 50_000,
    });
    await store.heartbeatWorker({
      workerId: 'w-b',
      maxConcurrent: 4,
      activeCount: 1,
      draining: false,
      claimProtocol: 1,
      at: 50_000,
    });
    // 4 instances × 2 cap would misread; the words say 6 slots, 3 busy.
    await expect(store.clusterCapacity(40_000)).resolves.toEqual({
      totalSlots: 6,
      busySlots: 3,
      freeSlots: 3,
      liveWorkers: 2,
    });
  });

  it('refreshes a replica word in place instead of colliding on restart', async () => {
    await store.heartbeatWorker({
      workerId: 'w-a',
      maxConcurrent: 2,
      activeCount: 2,
      draining: false,
      claimProtocol: 1,
      at: 50_000,
    });
    await store.heartbeatWorker({
      workerId: 'w-a',
      maxConcurrent: 2,
      activeCount: 0,
      draining: false,
      claimProtocol: 1,
      at: 52_000,
    });
    await expect(store.clusterCapacity(40_000)).resolves.toMatchObject({
      totalSlots: 2,
      busySlots: 0,
      liveWorkers: 1,
    });
  });

  it('counts a replica whose heartbeat fell behind the cutoff for nothing', async () => {
    await store.heartbeatWorker({
      workerId: 'w-live',
      maxConcurrent: 2,
      activeCount: 2,
      draining: false,
      claimProtocol: 1,
      at: 50_000,
    });
    await store.heartbeatWorker({
      workerId: 'w-dead',
      maxConcurrent: 2,
      activeCount: 2,
      draining: false,
      claimProtocol: 1,
      at: 20_000,
    });
    // w-dead's leases are expired too — its sessions are claimable again, so
    // its slots must not look busy.
    await expect(store.clusterCapacity(40_000)).resolves.toMatchObject({
      totalSlots: 2,
      busySlots: 2,
      freeSlots: 0,
      liveWorkers: 1,
    });
  });

  it('excludes draining replicas: their slots are nobody\u2019s pickup', async () => {
    await store.heartbeatWorker({
      workerId: 'w-live',
      maxConcurrent: 2,
      activeCount: 1,
      draining: false,
      claimProtocol: 1,
      at: 50_000,
    });
    await store.heartbeatWorker({
      workerId: 'w-stopping',
      maxConcurrent: 2,
      activeCount: 0,
      draining: true,
      claimProtocol: 1,
      at: 50_000,
    });
    await expect(store.clusterCapacity(40_000)).resolves.toMatchObject({
      totalSlots: 2,
      busySlots: 1,
      freeSlots: 1,
      liveWorkers: 1,
    });
  });

  it('reads an empty store as zero capacity, not saturation of a phantom runner', async () => {
    await expect(store.clusterCapacity(40_000)).resolves.toEqual({
      totalSlots: 0,
      busySlots: 0,
      freeSlots: 0,
      liveWorkers: 0,
    });
  });

  it('counts live non-draining runners below the required claim protocol', async () => {
    await store.heartbeatWorker({
      workerId: 'w-current',
      maxConcurrent: 2,
      activeCount: 0,
      draining: false,
      claimProtocol: 1,
      at: 50_000,
    });
    await store.heartbeatWorker({
      workerId: 'w-draining',
      maxConcurrent: 2,
      activeCount: 0,
      draining: true,
      claimProtocol: 1,
      at: 50_000,
    });
    // Pre-upgrade workers wrote no protocol column at all.
    for (const [workerId, at] of [
      ['w-legacy', 50_000],
      ['w-stale', 20_000],
    ] as const) {
      await pool.query(
        `INSERT INTO agent_runner_workers
           (worker_id, max_concurrent, active_count, draining, heartbeat_at)
         VALUES ($1, 2, 0, false, $2)`,
        [workerId, at],
      );
    }
    await expect(store.countWorkersBehindProtocol(40_000, 1)).resolves.toBe(1);
    await expect(store.countWorkersBehindProtocol(20_000, 1)).resolves.toBe(2);
    await expect(store.countWorkersBehindProtocol(40_000, 2)).resolves.toBe(2);
  });

  it('retracts a word outright on a clean shutdown', async () => {
    await store.heartbeatWorker({
      workerId: 'w-a',
      maxConcurrent: 2,
      activeCount: 1,
      draining: false,
      claimProtocol: 1,
      at: 50_000,
    });
    await store.removeRunnerWorker('w-a');
    await expect(store.clusterCapacity(40_000)).resolves.toMatchObject({
      totalSlots: 0,
      liveWorkers: 0,
    });
  });
});
