import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';
import type { UsageRecord } from '@/lib/server/usage-storage';

export const USAGE_RECORD_MIGRATIONS: SchemaMigrationSet = {
  store: 'usage-records',
  migrations: [
    {
      version: 1,
      name: 'baseline',
      up: `
CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  user_id TEXT,
  node_id TEXT NOT NULL,
  record JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_records_user_created_idx ON usage_records (user_id, created_at);
CREATE INDEX IF NOT EXISTS usage_records_node_created_idx ON usage_records (node_id, created_at);
CREATE INDEX IF NOT EXISTS usage_records_created_idx ON usage_records (created_at);
`,
    },
    {
      version: 2,
      name: 'owner-attribution',
      up: `ALTER TABLE usage_records RENAME COLUMN user_id TO owner_id;`,
    },
  ],
};

export async function ensureUsageRecordSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, USAGE_RECORD_MIGRATIONS);
}

export interface UsageFilter {
  ownerId?: string;
  nodeId?: string;
  months?: string[];
}

export async function insertUsageRecord(queryable: Queryable, record: UsageRecord): Promise<void> {
  await queryable.query(
    `INSERT INTO usage_records (id, created_at, owner_id, node_id, record)
     VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (id) DO NOTHING`,
    [record.id, record.createdAt, record.ownerId ?? null, record.nodeId, JSON.stringify(record)],
  );
}

export async function queryUsageRecords(
  queryable: Queryable,
  filter: UsageFilter,
): Promise<UsageRecord[]> {
  const result = await queryable.query<{ record: UsageRecord }>(
    `SELECT record FROM usage_records
      WHERE ($1::text IS NULL OR owner_id = $1)
        AND ($2::text IS NULL OR node_id = $2)
        AND ($3::text[] IS NULL OR to_char(to_timestamp(created_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM') = ANY($3))
      ORDER BY created_at, id`,
    [filter.ownerId ?? null, filter.nodeId ?? null, filter.months?.length ? filter.months : null],
  );
  return result.rows.map((row) => row.record);
}
