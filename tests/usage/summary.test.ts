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

  it('lists every day and hour of the window in the time zone asked for', async () => {
    const at = (iso: string): UsageRecord => ({
      id: iso,
      createdAt: Date.parse(iso),
      kind: 'llm',
      source: 'chat',
      providerId: 'openai',
      modelId: 'gpt-x',
      modelString: 'openai:gpt-x',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      unit: 'token',
    });
    vi.mocked(readUsageRecords).mockResolvedValue([
      at('2026-06-26T15:00:00Z'), // 23:00 on the 26th in Shanghai: before the window
      at('2026-06-28T17:30:00Z'), // 01:30 on the 29th
      at('2026-06-29T02:10:00Z'), // 10:10 on the 29th
    ]);

    const summary = await readUsageSummary({
      days: 3,
      timeZone: 'Asia/Shanghai',
      now: Date.parse('2026-06-29T03:00:00Z'),
    });

    expect(summary.totals.requests).toBe(2);
    expect([...new Set(summary.byDay.map((day) => day.key))].sort()).toEqual([
      '2026-06-27',
      '2026-06-28',
      '2026-06-29',
    ]);
    expect(summary.byHour.filter((hour) => hour.requests > 0).map((hour) => hour.key)).toEqual([
      '2026-06-29T01',
      '2026-06-29T10',
    ]);
    expect(new Set(summary.byHour.map((hour) => hour.key)).size).toBe(12);
  });
});
