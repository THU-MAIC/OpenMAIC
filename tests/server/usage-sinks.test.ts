import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const sinks = vi.hoisted(() => ({
  appendFile: vi.fn(),
  mkdir: vi.fn(),
  insert: vi.fn(),
  query: vi.fn(),
}));
vi.mock('fs', () => ({ promises: { appendFile: sinks.appendFile, mkdir: sinks.mkdir } }));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));
vi.mock('@/lib/persistence/usage-records', () => ({
  insertUsageRecord: sinks.insert,
  queryUsageRecords: sinks.query,
}));
import { recordUsage, readUsageRecords } from '@/lib/server/usage-storage';

beforeEach(async () => {
  vi.stubEnv('VITEST', '');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('DATABASE_URL', 'postgres://test-only');
  vi.stubEnv('OPENMAIC_NODE_ID', 'node-a');
  await import('@/lib/persistence/server-provider');
  await import('@/lib/persistence/usage-records');
  for (const mock of Object.values(sinks)) mock.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

const input = {
  userId: 'owner-a',
  kind: 'image' as const,
  source: 'image',
  providerId: 'example',
  modelId: 'model',
  modelString: 'example:model',
  quantity: 1,
};

it('keeps the local recovery record when PostgreSQL fails', async () => {
  sinks.insert.mockRejectedValueOnce(new Error('DB unavailable'));
  await recordUsage(input);
  const local = JSON.parse(sinks.appendFile.mock.calls[0][1]);
  expect(local).toMatchObject({ userId: 'owner-a', nodeId: 'node-a' });
  expect(sinks.insert.mock.calls[0][1]).toEqual(local);
});

it('writes PostgreSQL even when the local file fails, using unique record IDs', async () => {
  sinks.appendFile.mockRejectedValue(new Error('Disk full'));
  await recordUsage(input);
  await recordUsage(input);
  expect(sinks.insert).toHaveBeenCalledTimes(2);
  expect(sinks.insert.mock.calls[0][1].id).not.toBe(sinks.insert.mock.calls[1][1].id);
});

it('uses only PostgreSQL for reporting and propagates read failures', async () => {
  sinks.query.mockRejectedValueOnce(new Error('DB unavailable'));
  await expect(readUsageRecords({ userId: 'owner-a' })).rejects.toThrow('DB unavailable');
  expect(sinks.query).toHaveBeenCalledWith({}, { userId: 'owner-a' });
});
