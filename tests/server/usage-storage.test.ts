import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  recordGenerationUsage,
  recordUsage,
  readUsageRecords,
  type UsageRecordInput,
} from '@/lib/server/usage-storage';
import { withUsageOwner } from '@/lib/server/usage-context';

const persistence = vi.hoisted(() => ({ insert: vi.fn(), query: vi.fn(), provider: vi.fn() }));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: persistence.provider,
}));
vi.mock('@/lib/persistence/usage-records', () => ({
  insertUsageRecord: persistence.insert,
  queryUsageRecords: persistence.query,
}));

beforeEach(async () => {
  vi.stubEnv('VITEST', '');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('DATABASE_URL', 'postgres://test-only');
  vi.stubEnv('OPENMAIC_NODE_ID', 'node-a');
  persistence.insert.mockReset().mockResolvedValue(undefined);
  persistence.query.mockReset().mockResolvedValue([]);
  persistence.provider.mockReset().mockResolvedValue({ pool: {} });
  await import('@/lib/persistence/server-provider');
  await import('@/lib/persistence/usage-records');
});
afterEach(() => vi.unstubAllEnvs());
const input: UsageRecordInput = {
  source: 'chat',
  providerId: 'example',
  modelId: 'model',
  modelString: 'example:model',
  usage: {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 10,
    cacheCreationTokens: 5,
    reasoningTokens: 2,
  },
};

describe('PostgreSQL usage storage', () => {
  it('preserves token fields and attributes records to the server owner and node', async () => {
    await withUsageOwner('owner-a', () => recordUsage(input));
    expect(persistence.insert).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        ...input.usage,
        kind: 'llm',
        nodeId: 'node-a',
        ownerId: 'owner-a',
      }),
    );
    expect(persistence.insert.mock.calls[0][1]).not.toHaveProperty('totalCostUsd');
  });
  it('retains explicit run/material context and gives independent events unique IDs', async () => {
    await recordUsage({ ...input, ownerId: 'owner-b', runId: 'run-a', materialId: 'material-a' });
    await recordUsage(input);
    const first = persistence.insert.mock.calls[0][1];
    expect(first).toMatchObject({ ownerId: 'owner-b', runId: 'run-a', materialId: 'material-a' });
    expect(first.id).not.toBe(persistence.insert.mock.calls[1][1].id);
  });
  it.each(['image', 'video', 'tts', 'asr'] as const)(
    'preserves non-token usage for %s',
    async (kind) => {
      await recordGenerationUsage({
        kind,
        providerId: 'example',
        quantity: 5,
        unit: 'second',
        ownerId: 'owner-a',
        runId: 'run-a',
      });
      expect(persistence.insert.mock.calls[0][1]).toMatchObject({
        kind,
        quantity: 5,
        unit: 'second',
        ownerId: 'owner-a',
        runId: 'run-a',
        inputTokens: 0,
      });
    },
  );
  it('skips empty usage and non-positive quantities', async () => {
    await recordUsage({ ...input, usage: undefined });
    await recordGenerationUsage({
      kind: 'image',
      providerId: 'example',
      quantity: 0,
      unit: 'image',
    });
    expect(persistence.insert).not.toHaveBeenCalled();
  });
  it('logs a failed database write without failing generation', async () => {
    persistence.insert.mockRejectedValueOnce(new Error('DB unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(recordUsage(input)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
  it('queries only the shared database and propagates reporting failures', async () => {
    persistence.query.mockRejectedValueOnce(new Error('DB unavailable'));
    await expect(readUsageRecords({ months: ['2026-12'] })).rejects.toThrow('DB unavailable');
    expect(persistence.query).toHaveBeenCalledWith({}, { months: ['2026-12'] });
  });
  it('requires PostgreSQL rather than returning an empty local fallback', async () => {
    vi.stubEnv('DATABASE_URL', '');
    await expect(readUsageRecords()).rejects.toThrow('DATABASE_URL is required');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(recordUsage(input)).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }
    expect(persistence.insert).not.toHaveBeenCalled();
  });
  it('suppresses incidental writes from unmocked model tests', async () => {
    vi.stubEnv('VITEST', 'true');
    await recordUsage(input);
    expect(persistence.insert).not.toHaveBeenCalled();
  });
});
