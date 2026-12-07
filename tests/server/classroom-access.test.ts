import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
const actor: OwnerPrincipal = {
  ownerId: 'member',
  kind: 'user',
  roles: new Set(),
  assurance: 'verified',
  channel: 'request',
};
const context = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('@/lib/server/identity/resolve', () => ({ requireContextOwner: context.resolve }));
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('openmaic.classroom-access')];
  vi.resetModules();
  context.resolve.mockReset().mockResolvedValue(actor);
});
describe('classroom policy contract', () => {
  it('keeps the default path unchanged without resolving identity', async () => {
    const policy = await import('@/lib/server/classroom-access');
    expect(await policy.canAccessClassroom('stage', 'document')).toBe(true);
    expect(context.resolve).not.toHaveBeenCalled();
    expect(() =>
      policy.configureClassroomAccessPolicy({ name: 'late', authorize: () => false }),
    ).toThrow();
  });
  it('uses the resolved principal, keeps concurrent scopes isolated, and rechecks revocation', async () => {
    const policy = await import('@/lib/server/classroom-access');
    let member = true;
    policy.configureClassroomAccessPolicy({
      name: 'roster',
      authorize: ({ principal }) => member && principal.ownerId === 'member',
    });
    const results = await Promise.all(
      [actor, { ...actor, ownerId: 'outsider' }].map((principal) =>
        policy.withClassroomPrincipal(principal, () =>
          policy.canAccessClassroom('stage', 'runtime'),
        ),
      ),
    );
    expect(results).toEqual([true, false]);
    member = false;
    expect(await policy.canAccessClassroom('stage', 'media', actor)).toBe(false);
  });
  it('binds class methods and rejects invalid return values without granting access', async () => {
    const policy = await import('@/lib/server/classroom-access');
    class Host {
      name = 'host';
      authorize() {
        return this.name === 'host';
      }
    }
    policy.configureClassroomAccessPolicy(new Host());
    expect(await policy.canAccessClassroom('stage', 'document', actor)).toBe(true);
  });
  it('fails closed on malformed decisions and thrown errors', async () => {
    const policy = await import('@/lib/server/classroom-access');
    const authorize = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('policy unavailable'));
    policy.configureClassroomAccessPolicy({ name: 'broken', authorize });
    await expect(policy.canAccessClassroom('stage', 'media', actor)).rejects.toThrow('boolean');
    await expect(policy.canAccessClassroom('stage', 'runtime', actor)).rejects.toThrow(
      'policy unavailable',
    );
  });
  it('refuses duplicate and misspelled registrations', async () => {
    const policy = await import('@/lib/server/classroom-access');
    expect(() =>
      policy.configureClassroomAccessPolicy({ name: 'typo', autorize: () => true } as never),
    ).toThrow();
    policy.configureClassroomAccessPolicy({ name: 'first', authorize: () => true });
    expect(() =>
      policy.configureClassroomAccessPolicy({ name: 'second', authorize: () => true }),
    ).toThrow();
  });
});

it('rechecks admission for already-open runtime sessions and never grants another learner access', async () => {
  const policy = await import('@/lib/server/classroom-access');
  const { withClassroomRuntimePolicy } =
    await import('@/lib/server/classroom-access/runtime-store');
  let allowed = true;
  policy.configureClassroomAccessPolicy({ name: 'membership', authorize: () => allowed });
  const inner = {
    getSession: vi.fn(async () => ({ id: 'session', stageId: 'stage', learnerKey: 'member' })),
    setSessionStatus: vi.fn(),
    appendRecord: vi.fn(),
    listRecords: vi.fn(async () => []),
    createSession: vi.fn(),
    listSessions: vi.fn(async () => []),
  };
  const store = withClassroomRuntimePolicy(inner as never, actor);
  expect(await store.getSession('session')).toBeDefined();
  expect(
    await withClassroomRuntimePolicy(inner as never, { ...actor, ownerId: 'other' }).getSession(
      'session',
    ),
  ).toBeUndefined();
  allowed = false;
  expect(await store.getSession('session')).toBeUndefined();
  await expect(
    store.setSessionStatus('session', 'completed', new Date().toISOString()),
  ).rejects.toThrow();
  await expect(store.appendRecord({ sessionId: 'session' } as never)).rejects.toThrow();
  expect(inner.setSessionStatus).not.toHaveBeenCalled();
  expect(inner.appendRecord).not.toHaveBeenCalled();
});

it('refuses stateless PBL v2 when no authoritative classroom context can be checked', async () => {
  const policy = await import('@/lib/server/classroom-access');
  policy.configureClassroomAccessPolicy({ name: 'roster', authorize: () => true });
  const { POST } = await import('@/app/api/pbl/v2/evaluate/route');
  const { NextRequest } = await import('next/server');
  const response = await POST(
    new NextRequest('http://localhost/api/pbl/v2/evaluate', { method: 'POST', body: '{}' }),
  );
  expect(response.status).toBe(403);
  expect(await response.text()).toContain('CLASSROOM_CONTEXT_REQUIRED');
});

it('does not issue indirect bearer URLs when a policy is active', async () => {
  const policy = await import('@/lib/server/classroom-access');
  policy.configureClassroomAccessPolicy({ name: 'roster', authorize: () => true });
  const { createOwnerAssetStore, assetPrincipalForOwner } =
    await import('@/lib/persistence/owner-assets');
  const sign = vi.fn();
  const inner = { resolveIndirect: sign };
  const queryable = { query: vi.fn(async () => ({ rows: [{ stage_id: 'stage' }] })) };
  const store = createOwnerAssetStore(inner as never, { ownerId: 'member', queryable });
  expect(
    await policy.withClassroomPrincipal(actor, () =>
      store.resolveIndirect!(assetPrincipalForOwner('member'), 'asset' as never, {} as never),
    ),
  ).toBeUndefined();
  expect(sign).not.toHaveBeenCalled();
});
