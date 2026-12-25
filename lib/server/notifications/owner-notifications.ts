/**
 * Which of an owner's resources changed, as one durable, ordered stream: the
 * read behind the Runtime's `GET /v1/notifications`.
 *
 * A resource's own `seq`, written by the transaction that changes it, is the
 * record that it changed. `owner_notifications` keeps, per owner and resource,
 * the latest `seq` that was announced and the place of that announcement in
 * the owner's stream. A reader first gives every resource that moved past its
 * announced `seq` the owner's next numbers, then reads what is after its
 * cursor. Which resources there are is listed in `./sources.ts`.
 *
 * Numbers are given only to committed changes, by one transaction at a time
 * per owner. So they become visible in the order they were given: a change
 * that commits late gets a later number, never one a reader already passed.
 * The transactions that change a resource write nothing for this and wait for
 * nothing here, and a burst of changes (an outline arriving item by item)
 * costs one announcement per read. Rows are never deleted: the owner's highest
 * number must not fall.
 *
 * Rows numbered 0 and below are never sent. They record what the owner had of
 * a resource when its stream first covered it (`startsWith: 'changes'`), so an
 * owner with years of courses is not told of them all as new. The row with the
 * empty id says that this was done.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import { provider } from '@/lib/server/generation/run/store';
import type { FrameRead } from '@/lib/server/generation/run/stream';
import type { ResourceType } from '@/runtime/contract/schema/common';

import { NOTIFICATION_SOURCES, type NotificationSource } from './sources';

const PAGE = 500;

export type OwnerNotificationFrame =
  | {
      type: 'changed';
      seq: number;
      resource: { type: ResourceType; id: string };
      resourceSeq: number;
    }
  /** Everything up to `seq` has been sent; live changes follow. */
  | { type: 'caught_up'; from: number; seq: number };

/** The owner's resources that moved on since they were last announced to it. */
const UNANNOUNCED = NOTIFICATION_SOURCES.map(
  ({ type, select }) => `
  SELECT '${type}' AS type, r.id, r.seq, r.updated_at
    FROM (${select}) r
    LEFT JOIN owner_notifications n
      ON n.owner_id = $1 AND n.resource_type = '${type}' AND n.resource_id = r.id
   WHERE r.seq > COALESCE(n.resource_seq, 0)`,
).join('\n  UNION ALL');

/** Announcements of one owner take turns. What was read before has to be read again. */
async function lockAnnouncements(tx: Queryable, ownerId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `openmaic.owner-notifications:${ownerId}`,
  ]);
}

/** The sources whose starting point for this owner is not recorded yet. */
async function sourcesToStart(db: Queryable, ownerId: string): Promise<NotificationSource[]> {
  const { rows } = await db.query<{ resource_type: string }>(
    `SELECT resource_type FROM owner_notifications WHERE owner_id = $1 AND resource_id = ''`,
    [ownerId],
  );
  const started = new Set(rows.map((row) => row.resource_type));
  return NOTIFICATION_SOURCES.filter(
    ({ type, startsWith }) => startsWith === 'changes' && !started.has(type),
  );
}

/** Record what the owner has now of the resources its stream covers for the first time. */
async function recordStart(ownerId: string): Promise<void> {
  const { pool, withTransaction } = await provider();
  if ((await sourcesToStart(pool as unknown as Queryable, ownerId)).length === 0) return;
  await withTransaction(async (tx) => {
    await lockAnnouncements(tx, ownerId);
    for (const { type, select } of await sourcesToStart(tx, ownerId)) {
      await tx.query(
        `INSERT INTO owner_notifications (owner_id, resource_type, resource_id, resource_seq, seq)
         SELECT $1, '${type}', r.id, r.seq,
                (SELECT LEAST(COALESCE(min(seq), 1), 1) FROM owner_notifications WHERE owner_id = $1)
                  - row_number() OVER ()
           FROM (SELECT '' AS id, 0::bigint AS seq
                 UNION ALL
                 SELECT s.id, s.seq FROM (${select}) s) r`,
        [ownerId],
      );
    }
  });
}

async function announceChanges(ownerId: string): Promise<void> {
  const { pool, withTransaction } = await provider();
  const pending = await pool.query(`${UNANNOUNCED} LIMIT 1`, [ownerId]);
  if (pending.rows.length === 0) return;
  await withTransaction(async (tx) => {
    await lockAnnouncements(tx, ownerId);
    // A statement of its own: its snapshot has to be taken under the lock.
    await tx.query(
      `INSERT INTO owner_notifications (owner_id, resource_type, resource_id, resource_seq, seq)
       SELECT $1, c.type, c.id, c.seq,
              (SELECT COALESCE(max(seq), 0) FROM owner_notifications WHERE owner_id = $1)
                + row_number() OVER (ORDER BY c.updated_at, c.type, c.id)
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

export interface NotificationStart {
  /** Send what comes after this number; 0 for a client without a cursor. */
  readonly after: number;
  /** Without a cursor, send only what changes from now on. */
  readonly tail?: boolean;
}

/**
 * The owner's changes after `after`, in order. A resource is sent once, at its
 * latest change. A cursor this owner was never given (it is past the newest
 * number) starts from the beginning. `caught_up.from` says where it started.
 */
export function readOwnerNotifications(
  ownerId: string,
  { after, tail }: NotificationStart,
): FrameRead<OwnerNotificationFrame> {
  let from: number | undefined;
  let cursor = 0;
  let caughtUp = false;
  return async (write) => {
    if (from === undefined) {
      for (const { provision } of NOTIFICATION_SOURCES) await provision?.();
      await recordStart(ownerId);
    }
    await announceChanges(ownerId);
    const { pool } = await provider();
    if (from === undefined) {
      const latest = await latestSeq(pool as unknown as Queryable, ownerId);
      if (tail && after === 0) from = latest;
      else from = after > latest ? 0 : after;
      cursor = from;
    }
    for (;;) {
      const page = await pool.query<{
        seq: string;
        resource_type: ResourceType;
        resource_id: string;
        resource_seq: string;
      }>(
        `SELECT seq, resource_type, resource_id, resource_seq FROM owner_notifications
          WHERE owner_id = $1 AND seq > $2 ORDER BY seq LIMIT ${PAGE}`,
        [ownerId, cursor],
      );
      for (const row of page.rows) {
        const frame = {
          type: 'changed' as const,
          seq: Number(row.seq),
          resource: { type: row.resource_type, id: row.resource_id },
          resourceSeq: Number(row.resource_seq),
        };
        if (!write(frame)) return;
        cursor = frame.seq;
      }
      if (page.rows.length < PAGE) break;
    }
    if (!caughtUp) caughtUp = write({ type: 'caught_up', from, seq: cursor });
  };
}
