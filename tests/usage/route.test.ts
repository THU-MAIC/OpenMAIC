import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/usage/route';
import { readUsageRecords, type UsageRecord } from '@/lib/server/usage-storage';

const identity = vi.hoisted(() => ({ admin: false, ownerId: 'user-a' }));
vi.mock('@/lib/server/identity/with-owner', () => ({
  withRequestOwner: (_req: unknown, handler: (principal: unknown, headers: Headers) => unknown) =>
    handler(
      { ownerId: identity.ownerId, roles: new Set(identity.admin ? ['admin'] : []) },
      new Headers({ 'Set-Cookie': 'owner=server-identity' }),
    ),
}));

vi.mock('@/lib/server/usage-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/usage-storage')>();
  return {
    ...actual,
    readUsageRecords: vi.fn(),
  };
});

describe('GET /api/usage', () => {
  it.each(['?scope=all', '?userId=user-b', '?scope=all&nodeId=node-a'])(
    'rejects another scope before reading records: %s',
    async (query) => {
      identity.admin = false;
      vi.mocked(readUsageRecords).mockClear();
      expect((await GET(new NextRequest(`http://localhost/api/usage${query}`))).status).toBe(403);
      expect(readUsageRecords).not.toHaveBeenCalled();
    },
  );

  it('pins personal reporting to the server identity', async () => {
    identity.admin = false;
    vi.mocked(readUsageRecords).mockResolvedValueOnce([]);
    const response = await GET(new NextRequest('http://localhost/api/usage?nodeId=node-a'));
    expect(readUsageRecords).toHaveBeenLastCalledWith({
      userId: 'user-a',
      nodeId: 'node-a',
      months: undefined,
    });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('lets administrators filter global usage by user and node', async () => {
    identity.admin = true;
    vi.mocked(readUsageRecords).mockResolvedValueOnce([]);
    const response = await GET(
      new NextRequest(
        'http://localhost/api/usage?scope=all&userId=user-b&nodeId=node-b&months=2026-12',
      ),
    );
    expect(response.status).toBe(200);
    expect(readUsageRecords).toHaveBeenLastCalledWith({
      userId: 'user-b',
      nodeId: 'node-b',
      months: ['2026-12'],
    });
    identity.admin = false;
  });

  it('reports a storage failure rather than returning local or empty totals', async () => {
    vi.mocked(readUsageRecords).mockRejectedValueOnce(new Error('database-secret'));
    const response = await GET(new NextRequest('http://localhost/api/usage'));
    expect(response.status).toBe(500);
    expect(response.headers.get('set-cookie')).toContain('owner=server-identity');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.text()).not.toContain('database-secret');
  });

  it.each(['?months=2026-99', '?scope=other', '?userId=', '?nodeId='])(
    'rejects malformed filters: %s',
    async (query) => {
      expect((await GET(new NextRequest(`http://localhost/api/usage${query}`))).status).toBe(400);
    },
  );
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

    const response = await GET(new NextRequest('http://localhost/api/usage'));
    const body = await response.json();

    expect(body.totals.llmTokens).toBe(120);
    expect(body.byModel[0].totalTokens).toBe(120);
    expect(body.byModel[0].cacheReadTokens).toBe(30);
    expect(body.byModel[0].cacheCreationTokens).toBe(10);
  });
});
