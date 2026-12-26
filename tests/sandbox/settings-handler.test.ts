import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
const state = vi.hoisted(() => ({ reads: vi.fn(), writes: vi.fn(), log: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: state.log, warn: state.log, error: state.log, debug: state.log }),
}));
vi.mock('@/lib/server/sandbox/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/sandbox/settings')>();
  return { ...actual, sandboxSettingsView: state.reads, saveSandboxSettings: state.writes };
});
import { SandboxError } from '@/lib/sandbox/errors';
import { getSandboxSettings, updateSandboxSettings } from '@/runtime/handlers/sandbox-settings';

const ADMIN = { kind: 'user', assurance: 'verified', roles: ['admin'] };

function call(
  handler: typeof getSandboxSettings | typeof updateSandboxSettings,
  { roles, ...principal }: Record<string, unknown> = ADMIN,
) {
  const caller = {
    principal: { ownerId: 'owner', ...principal, roles: new Set(roles as string[]) },
  };
  return handler({ caller, params: {}, body: { revision: 0 } } as never) as Promise<{
    kind: string;
    status: number;
    error?: { code: string; message: string };
  }>;
}

afterEach(() => vi.clearAllMocks());

describe('sandbox settings handlers', () => {
  it.each([
    ['a user without the role', { ...ADMIN, roles: [] }],
    ['an anonymous owner', { ...ADMIN, kind: 'anonymous' }],
    ['an owner of this very request', { ...ADMIN, assurance: 'minted' }],
  ])('refuse %s before accessing settings', async (_, principal) => {
    expect(await call(getSandboxSettings, principal)).toMatchObject({ kind: 'error', status: 403 });
    expect(await call(updateSandboxSettings, principal)).toMatchObject({
      kind: 'error',
      status: 403,
    });
    expect(state.reads).not.toHaveBeenCalled();
    expect(state.writes).not.toHaveBeenCalled();
  });

  it('show an administrator the settings, read-only ones of the deployment included', async () => {
    const view = { locked: true, source: 'deployment', keySet: true };
    state.reads.mockResolvedValue(view);
    expect(await call(getSandboxSettings)).toEqual({ kind: 'json', status: 200, body: view });
  });

  it('pass a refusal of the sandbox on, and hide any other error', async () => {
    state.writes.mockRejectedValueOnce(
      new SandboxError('SANDBOX_CONFLICT', 409, 'Reload the settings'),
    );
    expect(await call(updateSandboxSettings)).toMatchObject({
      status: 409,
      error: { code: 'SANDBOX_CONFLICT', message: 'Reload the settings' },
    });
    state.writes.mockRejectedValueOnce(new Error('secret-sensitive-detail'));
    const answer = await call(updateSandboxSettings);
    expect(answer).toMatchObject({ status: 503, error: { code: 'SANDBOX_UNAVAILABLE' } });
    expect(JSON.stringify([answer, state.log.mock.calls])).not.toContain('secret-sensitive-detail');
  });
});
