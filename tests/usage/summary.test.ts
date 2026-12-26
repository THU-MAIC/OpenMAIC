import { describe, expect, it, vi } from 'vitest';
import { readUsageRecords, type UsageRecord } from '@/lib/server/usage-storage';
import { readUsageSummary } from '@/lib/server/usage-summary';

vi.mock('@/lib/server/usage-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/usage-storage')>();
  return {
    ...actual,
    readUsageRecords: vi.fn(),
  };
});

describe('the usage summary', () => {
  it('does not add cache detail fields again to displayed token totals', async () => {
    const record: UsageRecord = {
      id: '1',
      createdAt: Date.UTC(2026, 5, 29),
      kind: 'llm',
      source: 'chat',
      providerId: 'openai',
      modelId: 'gpt-x',
      modelString: 'openai:gpt-x',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheCreationTokens: 10,
      reasoningTokens: 0,
      unit: 'token',
    };
    vi.mocked(readUsageRecords).mockResolvedValueOnce([record]);

    const summary = await readUsageSummary();

    expect(summary.totals.llmTokens).toBe(120);
    expect(summary.byModel[0]!.totalTokens).toBe(120);
    expect(summary.byModel[0]!.cacheReadTokens).toBe(30);
    expect(summary.byModel[0]!.cacheCreationTokens).toBe(10);
  });
});
