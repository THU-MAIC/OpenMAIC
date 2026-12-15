import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  configureGenerationRunHooks,
  resetGenerationRunHooksForTests,
} from '@/lib/server/generation-run-hooks/registry';
import { runGenerationExecution } from '@/lib/server/generation-run-hooks/runtime';
import type { GenerationExecutionContext } from '@/lib/server/generation-run-hooks/types';
import { usageExecution, withUsageOwner } from '@/lib/server/usage-context';
import {
  recordGenerationUsage,
  recordUsage,
  type UsageRecord,
  type UsageRecordInput,
} from '@/lib/server/usage-storage';

const persistence = vi.hoisted(() => ({ insert: vi.fn(), provider: vi.fn() }));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: persistence.provider,
}));
vi.mock('@/lib/persistence/usage-records', () => ({
  insertUsageRecord: persistence.insert,
  queryUsageRecords: vi.fn(),
}));

beforeEach(() => {
  resetGenerationRunHooksForTests();
  vi.stubEnv('VITEST', '');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('DATABASE_URL', 'postgres://test-only');
  vi.stubEnv('OPENMAIC_NODE_ID', 'node-a');
  persistence.insert.mockReset().mockResolvedValue(undefined);
  persistence.provider.mockReset().mockResolvedValue({ pool: {} });
});
afterEach(() => {
  resetGenerationRunHooksForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const llm: UsageRecordInput = {
  source: 'scene-content',
  providerId: 'example',
  modelId: 'model',
  modelString: 'example:model',
  usage: {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
  },
};

const run: GenerationExecutionContext = {
  kind: 'generation-run',
  runId: 'run-1',
  ownerId: 'owner-started',
  currentOwnerId: 'owner-now',
  attributes: { plan: 'p' },
  takeover: false,
};
const extraction: GenerationExecutionContext = {
  kind: 'material-extraction',
  materialId: 'material-1',
  ownerId: 'owner-1',
  currentOwnerId: 'owner-1',
};

const stored = (): UsageRecord[] => persistence.insert.mock.calls.map((call) => call[1]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('usage attribution inside claimed executions', () => {
  it('attributes a run’s usage to its run and current owner, with no hooks registered', async () => {
    const result = await runGenerationExecution(run, async () => {
      await recordUsage(llm);
      await recordGenerationUsage({
        kind: 'tts',
        unit: 'character',
        providerId: 'tts',
        quantity: 120,
      });
      return 'done';
    });
    expect(result).toEqual({ ran: true, value: 'done' });
    expect(stored()).toEqual([
      expect.objectContaining({ runId: 'run-1', ownerId: 'owner-now', kind: 'llm' }),
      expect.objectContaining({ runId: 'run-1', ownerId: 'owner-now', kind: 'tts', quantity: 120 }),
    ]);
    expect(stored()[0]).not.toHaveProperty('materialId');
  });

  it('attributes an extraction’s usage to its material', async () => {
    await runGenerationExecution(extraction, () => recordUsage(llm));
    expect(stored()[0]).toMatchObject({ materialId: 'material-1', ownerId: 'owner-1' });
    expect(stored()[0]).not.toHaveProperty('runId');
  });

  it('keeps the scope across background work started inside the execution', async () => {
    let background: Promise<void> | undefined;
    await runGenerationExecution(run, async () => {
      // Like recordUsageSafe: started inside, finished after the execution returned.
      background = (async () => {
        await settle();
        await recordUsage(llm);
      })();
    });
    await background;
    expect(stored()[0]).toMatchObject({ runId: 'run-1', ownerId: 'owner-now' });
  });

  it('runs inside the host’s wrapExecution scope too', async () => {
    const seen: (GenerationExecutionContext | undefined)[] = [];
    configureGenerationRunHooks({
      name: 'host',
      wrapExecution: (_context, execute) => {
        seen.push(usageExecution());
        return execute();
      },
    });
    await runGenerationExecution(run, async () => {
      seen.push(usageExecution());
      await recordUsage(llm);
    });
    // Ours is set inside the host's wrapper, so the host's own scope is the outer one.
    expect(seen).toEqual([undefined, run]);
    expect(stored()[0]).toMatchObject({ runId: 'run-1' });
  });

  it('leaves usage outside an execution as it was', async () => {
    const onUsage = vi.fn();
    configureGenerationRunHooks({ name: 'host', onUsage });
    await withUsageOwner('owner-request', () => recordUsage(llm));
    expect(stored()[0]).toMatchObject({ ownerId: 'owner-request' });
    expect(stored()[0]).not.toHaveProperty('runId');
    expect(onUsage).not.toHaveBeenCalled();
  });

  it('keeps run and material ids the caller passes', async () => {
    await runGenerationExecution(run, () => recordUsage({ ...llm, runId: 'run-explicit' }));
    expect(stored()[0]).toMatchObject({ runId: 'run-explicit' });
  });
});

describe('onUsage', () => {
  it('is told each record once, with its execution', async () => {
    const onUsage = vi.fn();
    configureGenerationRunHooks({ name: 'host', onUsage });
    await runGenerationExecution(run, async () => {
      await recordUsage(llm);
      await recordUsage(llm);
    });
    expect(onUsage).toHaveBeenCalledTimes(2);
    const [record, context] = onUsage.mock.calls[0];
    expect(record).toEqual(stored()[0]);
    expect(context).toBe(run);
    expect(onUsage.mock.calls[0][0].id).not.toBe(onUsage.mock.calls[1][0].id);
  });

  it('is told about usage the database refused', async () => {
    const onUsage = vi.fn();
    configureGenerationRunHooks({ name: 'host', onUsage });
    persistence.insert.mockRejectedValue(new Error('database down'));
    await runGenerationExecution(extraction, () => recordUsage(llm));
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ materialId: 'material-1' }),
      extraction,
    );
  });

  it('never affects the record or the execution when it throws or rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    configureGenerationRunHooks({
      name: 'host',
      onUsage: (record) => {
        if (record.kind === 'llm') throw new Error('sync');
        return Promise.reject(new Error('async'));
      },
    });
    const result = await runGenerationExecution(run, async () => {
      await recordUsage(llm);
      await recordGenerationUsage({ kind: 'image', unit: 'image', providerId: 'img', quantity: 1 });
      return 'done';
    });
    await settle();
    expect(result).toEqual({ ran: true, value: 'done' });
    expect(stored()).toHaveLength(2);
    warn.mockRestore();
  });

  it('cannot change the stored record', async () => {
    configureGenerationRunHooks({
      name: 'host',
      onUsage: (record) => {
        (record as { ownerId?: string }).ownerId = 'someone-else';
      },
    });
    await runGenerationExecution(run, () => recordUsage(llm));
    expect(stored()[0]).toMatchObject({ ownerId: 'owner-now' });
  });

  it('is rejected when it is not a function', () => {
    expect(() => configureGenerationRunHooks({ name: 'h', onUsage: 'x' } as never)).toThrow(
      /onUsage to be a function/,
    );
  });
});
