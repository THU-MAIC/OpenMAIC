import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  runtimeEnabled: true,
  countLiveLeases: vi.fn(),
  resolveRequestOwnerId: vi.fn(),
  leaseTtlMs: 10_000,
  maxConcurrent: 2,
}));

vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeEnabled: () => mocks.runtimeEnabled,
  isAgentRuntimeConfigured: () => mocks.runtimeEnabled,
}));

vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);

vi.mock('@/lib/server/agent-runtime/store', () => ({
  getAgentSessionStore: async () => ({
    countLiveLeases: mocks.countLiveLeases,
  }),
}));

vi.mock('@/lib/server/agent-runtime/config', () => ({
  agentRuntimeConfig: {
    get leaseTtlMs() {
      return mocks.leaseTtlMs;
    },
    get maxConcurrent() {
      return mocks.maxConcurrent;
    },
  },
}));

import { GET } from '@/app/api/agent/queue/route';

function get() {
  return GET(new NextRequest('http://localhost/api/agent/queue', { method: 'GET' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runtimeEnabled = true;
  mocks.leaseTtlMs = 10_000;
  mocks.maxConcurrent = 2;
  mocks.resolveRequestOwnerId.mockImplementation(
    (_request: NextRequest, responseHeaders: Headers) => {
      responseHeaders.append('Set-Cookie', 'anonymous_id=test; Path=/; HttpOnly');
      return 'anon:test';
    },
  );
});

describe('agent queue probe route', () => {
  it('is hidden while the runtime is not configured', async () => {
    mocks.runtimeEnabled = false;
    const response = await get();
    expect(response.status).toBe(404);
    expect(mocks.countLiveLeases).not.toHaveBeenCalled();
  });

  it('reads the live leases with the runner lease TTL as the staleness cutoff', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(50_000);
      mocks.countLiveLeases.mockResolvedValue(1);
      const response = await get();
      expect(response.status).toBe(200);
      // 50_000 - 10_000: a heartbeat the runner itself would still accept.
      expect(mocks.countLiveLeases).toHaveBeenCalledWith(40_000);
      await expect(response.json()).resolves.toEqual({ saturated: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports saturated only when the live leases reach the concurrency cap', async () => {
    mocks.countLiveLeases.mockResolvedValue(2);
    const response = await get();
    await expect(response.json()).resolves.toEqual({ saturated: true });

    mocks.countLiveLeases.mockResolvedValue(3);
    await expect((await get()).json()).resolves.toEqual({ saturated: true });
  });

  it('propagates a newly minted owner cookie like the other agent routes', async () => {
    mocks.countLiveLeases.mockResolvedValue(0);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('anonymous_id=test');
  });
});
