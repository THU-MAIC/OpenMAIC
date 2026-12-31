import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnerPrincipal } from '@/lib/server/identity';
import { SandboxError } from '@/lib/sandbox/errors';
vi.mock('server-only', () => ({}));
const state = vi.hoisted(() => ({
  config: vi.fn(),
  sandboxEnabled: vi.fn(),
  createDocument: vi.fn(),
  loadDocument: vi.fn(),
  beforeAssetAllocate: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('@/lib/server/sandbox/settings', () => ({
  resolvedSandboxConfig: state.config,
  sandboxWorkspaceEnabled: state.sandboxEnabled,
}));
vi.mock('@/lib/server/sandbox/store', () => ({ SandboxStore: { open: vi.fn(async () => ({})) } }));
vi.mock('@/lib/server/sandbox/providers/e2b-compatible', () => ({
  E2BCompatibleSandboxProvider: class {},
}));
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getOwnerScopedDocumentStore: async () => ({
    createDocument: state.createDocument,
    loadDocument: state.loadDocument,
  }),
}));
vi.mock('@/lib/server/persistence-hooks/registry', () => ({
  getPersistenceHooks: () => ({ name: 'test', beforeAssetAllocate: state.beforeAssetAllocate }),
}));
vi.mock('next/navigation', () => ({ notFound: state.notFound }));
vi.mock('@/app/pbl-v3/pbl-examples', () => ({ default: () => null }));

import { createSample } from '@/lib/server/pbl-v3/study-service';
import PBLExamplesPage from '@/app/pbl-v3/page';

const user: OwnerPrincipal = {
  ownerId: 'owner',
  kind: 'user',
  assurance: 'verified',
  roles: new Set(),
};
const anonymous: OwnerPrincipal = {
  ownerId: 'anonymous-owner',
  kind: 'anonymous',
  assurance: 'unverified-legacy',
  roles: new Set(),
};
const shared: OwnerPrincipal = { ...user, ownerId: 'team', kind: 'shared' };
const disabled = new SandboxError('SANDBOX_DISABLED', 503, 'Sandbox provider is not configured.');
const classroomId = 'pbl-00000000-0000-4000-8000-000000000000';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('OWNER_SINGLE_USER', 'false');
  vi.stubEnv('OWNER_SINGLE_USER_ID', '');
  state.notFound.mockImplementation(() => {
    throw new Error('NEXT_NOT_FOUND');
  });
  state.config.mockResolvedValue({});
  state.loadDocument.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe('creating a sample classroom', () => {
  it.each([
    ['anonymous', anonymous],
    ['shared', shared],
    ['user', user],
  ])('refuses a %s principal while the sandbox is off', async (_, principal) => {
    state.config.mockRejectedValue(disabled);
    await expect(createSample(principal, classroomId, undefined)).rejects.toBe(disabled);
    expect(state.createDocument).not.toHaveBeenCalled();
  });

  it.each([
    ['anonymous', anonymous],
    ['shared', shared],
    ['user', user],
  ])('creates the classroom for a %s principal, which needs no role', async (_, principal) => {
    await expect(createSample(principal, classroomId, undefined)).resolves.toMatchObject({
      id: classroomId,
    });
    expect(state.createDocument).toHaveBeenCalledTimes(1);
  });
});

describe('the sample page', () => {
  it('is not found while the sandbox is off', async () => {
    state.sandboxEnabled.mockResolvedValue(false);
    await expect(PBLExamplesPage()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('renders while the sandbox is on', async () => {
    state.sandboxEnabled.mockResolvedValue(true);
    await expect(PBLExamplesPage()).resolves.toBeTruthy();
    expect(state.notFound).not.toHaveBeenCalled();
  });
});
