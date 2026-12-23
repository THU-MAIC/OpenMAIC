import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  locked: vi.fn((): unknown[] => []),
  requestCancel: vi.fn(),
}));

vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeEnabled: () => true,
  isAgentRuntimeConfigured: () => true,
}));
vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(() => 'owner-1'),
);
vi.mock('@/lib/server/agent-runtime/store', () => ({
  agentSessionStoreIn: () => ({ requestCancel: mocks.requestCancel }),
}));
vi.mock('@/lib/server/agent-runtime/session-materials', () => ({
  getSessionMaterialQueryable: async () => ({}),
}));
vi.mock('@/lib/persistence/owner-transaction', async () =>
  (await import('../helpers/owner-transaction-mock')).ownerTransactionModule(mocks.locked),
);

import { POST } from '@/app/api/agent/sessions/[id]/cancel/route';

function call() {
  return POST(new NextRequest('http://localhost/api/agent/sessions/session-1/cancel'), {
    params: Promise.resolve({ id: 'session-1' }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.locked.mockReturnValue([{ status: 'running', locale: null }]);
});

describe('POST agent session cancellation', () => {
  it('durably requests cancellation for an owned live session', async () => {
    const response = await call();

    expect(response.status).toBe(202);
    expect(mocks.requestCancel).toHaveBeenCalledWith('session-1');
    await expect(response.json()).resolves.toEqual({ id: 'session-1', cancelRequested: true });
  });

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    'returns a structured terminal conflict for %s',
    async (status) => {
      mocks.locked.mockReturnValue([{ status, locale: null }]);

      const response = await call();
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: 'SESSION_ALREADY_TERMINAL',
        status,
        error: `session is already ${status}`,
      });
      expect(mocks.requestCancel).not.toHaveBeenCalled();
    },
  );

  it('hides a foreign session', async () => {
    mocks.locked.mockReturnValue([]);

    expect((await call()).status).toBe(404);
    expect(mocks.requestCancel).not.toHaveBeenCalled();
  });
});

it('does not expose or control a teaching session through the generic API', async () => {
  const id = 'pbl-role-owned';
  const response = await POST(new NextRequest('http://localhost/api/agent/sessions/' + id), {
    params: Promise.resolve({ id }),
  });
  expect(response.status).toBe(404);
  expect(mocks.locked).not.toHaveBeenCalled();
  expect(mocks.requestCancel).not.toHaveBeenCalled();
});
