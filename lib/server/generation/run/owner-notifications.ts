/**
 * Which of an owner's runs changed, as one durable, ordered stream: the read
 * behind the Runtime's `GET /v1/notifications`.
 *
 * A run's own `seq`, written by the transaction that changes the run, is the
 * record that it changed. `owner_notifications` keeps, per owner and run, the
 * latest `seq` that was announced and the place of that announcement in the
 * owner's stream. A reader first gives every run that moved past its announced
 * `seq` the owner's next numbers, then reads what is after its cursor.
 *
 * Numbers are given only to committed changes, by one transaction at a time
 * per owner. So they become visible in the order they were given: a change
 * that commits late gets a later number, never one a reader already passed.
 * Run transactions write nothing for this and wait for nothing here, and a
 * burst of changes (an outline arriving item by item) costs one announcement
 * per read. Rows are never deleted: the owner's highest number must not fall.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import { OWNED_BY, provider } from './store';
import type { FrameRead } from './stream';

const PAGE = 500;

export type OwnerNotificationFrame =
  | { type: 'changed'; seq: number; runId: string; runSeq: number }
  /** Everything up to `seq` has been sent; live changes follow. */
  | { type: 'caught_up'; from: number; seq: number };

/** The owner's runs that moved on since they were last announced to it. */
const UNANNOUNCED = `
  SELECT r.id, r.seq, r.updated_at
    FROM (SELECT id, seq, updated_at FROM generation_runs WHERE ${OWNED_BY('$1')}) r
    LEFT JOIN owner_notifications n
      ON n.owner_id = $1 AND n.resource_type = 'generation' AND n.resource_id = r.id
   WHERE r.seq > COALESCE(n.resource_seq, 0)`;

async function announceChanges(ownerId: string): Promise<void> {
  const { pool, withTransaction } = await provider();
  const pending = await pool.query(`${UNANNOUNCED} LIMIT 1`, [ownerId]);
  if (pending.rows.length === 0) return;
  await withTransaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `openmaic.owner-notifications:${ownerId}`,
    ]);
    // A statement of its own: its snapshot has to be taken under the lock.
    await tx.query(
      `INSERT INTO owner_notifications (owner_id, resource_type, resource_id, resource_seq, seq)
       SELECT $1, 'generation', c.id, c.seq,
              (SELECT COALESCE(max(seq), 0) FROM owner_notifications WHERE owner_id = $1)
                + row_number() OVER (ORDER BY c.updated_at, c.id)
         FROM (${UNANNOUNCED}) c
       ON CONFLICT (owner_id, resource_type, resource_id)
       DO UPDATE SET resource_seq = EXCLUDED.resource_seq, seq = EXCLUDED.seq`,
      [ownerId],
    );
  });
}

async function latestSeq(db: Queryable, ownerId: string): Promise<number> {
  const latest = await db.query<{ seq: string | number }>(
    'SELECT COALESCE(max(seq), 0) AS seq FROM owner_notifications WHERE owner_id = $1',
    [ownerId],
  );
  return Number(latest.rows[0]!.seq);
}

/**
 * The owner's changes after `after`, in order. A run is sent once, at its
 * latest change. A cursor this owner was never given (it is past the newest
 * number) starts from the beginning, which `caught_up.from` says.
 */
export function readOwnerNotifications(
  ownerId: string,
  after: number,
): FrameRead<OwnerNotificationFrame> {
  let from: number | undefined;
  let cursor = 0;
  let caughtUp = false;
  return async (write) => {
    await announceChanges(ownerId);
    const { pool } = await provider();
    if (from === undefined) {
      from = after > (await latestSeq(pool as unknown as Queryable, ownerId)) ? 0 : after;
      cursor = from;
    }
    for (;;) {
      const page = await pool.query<{ seq: string; resource_id: string; resource_seq: string }>(
        `SELECT seq, resource_id, resource_seq FROM owner_notifications
          WHERE owner_id = $1 AND seq > $2 ORDER BY seq LIMIT ${PAGE}`,
        [ownerId, cursor],
      );
      for (const row of page.rows) {
        const frame = {
          type: 'changed' as const,
          seq: Number(row.seq),
          runId: row.resource_id,
          runSeq: Number(row.resource_seq),
        };
        if (!write(frame)) return;
        cursor = frame.seq;
      }
      if (page.rows.length < PAGE) break;
    }
    if (!caughtUp) caughtUp = write({ type: 'caught_up', from, seq: cursor });
  };
}
