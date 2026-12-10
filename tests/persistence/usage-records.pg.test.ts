import { Pool } from 'pg';
import { applySchemaMigrations } from '@openmaic/storage/pg-migrations';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  USAGE_RECORD_MIGRATIONS,
  ensureUsageRecordSchema,
  insertUsageRecord,
  queryUsageRecords,
} from '@/lib/persistence/usage-records';
import type { UsageRecord } from '@/lib/server/usage-storage';

const url = process.env.PG_CONTRACT_URL;

describe.skipIf(!url)('shared usage records (PostgreSQL)', () => {
  let admin: Pool;
  let first: Pool;
  let second: Pool;
  const schema = `usage_test_${randomUUID().replaceAll('-', '')}`;
  beforeAll(async () => {
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    first = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    second = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applySchemaMigrations(first, {
      ...USAGE_RECORD_MIGRATIONS,
      migrations: USAGE_RECORD_MIGRATIONS.migrations.slice(0, 1),
    });
    await ensureUsageRecordSchema(first);
    await ensureUsageRecordSchema(second);
  });
  afterAll(async () => {
    await first?.end();
    await second?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it('aggregates two writers consistently, filters identities and nodes, and deduplicates retries', async () => {
    const record = (id: string, ownerId: string | undefined, nodeId: string): UsageRecord => ({
      id,
      ownerId,
      nodeId,
      createdAt: Date.UTC(2026, 11, 1),
      kind: 'llm',
      source: 'chat',
      providerId: 'example',
      modelId: 'model',
      modelString: 'example:model',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
    });
    const a = { ...record('a', 'user-a', 'node-a'), runId: 'run-a', materialId: 'material-a' };
    await Promise.all([
      insertUsageRecord(first, a),
      insertUsageRecord(second, record('b', 'user-b', 'node-b')),
      insertUsageRecord(second, record('historical', undefined, 'node-b')),
    ]);
    await insertUsageRecord(second, a);
    const rows = await queryUsageRecords(first, {});
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.id === 'a')).toMatchObject({
      runId: 'run-a',
      materialId: 'material-a',
      ownerId: 'user-a',
    });
    expect(await queryUsageRecords(second, {})).toEqual(rows);
    expect((await queryUsageRecords(first, { ownerId: 'user-a' })).map((r) => r.id)).toEqual(['a']);
    expect(
      (await queryUsageRecords(first, { nodeId: 'node-b', ownerId: 'user-b' })).map((r) => r.id),
    ).toEqual(['b']);
    expect(await queryUsageRecords(first, { months: ['2026-10'] })).toEqual([]);
    expect(await queryUsageRecords(first, { months: ['2026-12'] })).toHaveLength(3);
  });
});
