import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  remove: vi.fn(async () => true),
  locked: vi.fn((): unknown[] => [{ status: 'succeeded', locale: null }]),
}));
vi.mock('@/lib/server/identity/resolve', () => ({
  requireContextOwner: async () => ({ ownerId: 'owner-a' }),
}));
vi.mock('@/lib/server/agent-runtime/store', () => ({
  agentSessionStoreIn: () => ({ softDeleteSession: mocks.remove }),
}));
vi.mock('@/lib/server/agent-runtime/session-materials', () => ({
  getSessionMaterialQueryable: async () => ({}),
}));
vi.mock('@/lib/persistence/owner-transaction', async () =>
  (await import('../helpers/owner-transaction-mock')).ownerTransactionModule(mocks.locked),
);
import { deleteWorkspaceSession } from '@/lib/workbench/workspace-actions';
beforeEach(() => vi.clearAllMocks());
it('refuses deletion of internal teaching sessions on the server', async () => {
  expect(await deleteWorkspaceSession('pbl-role-internal')).toEqual({ deleted: false });
  expect(mocks.remove).not.toHaveBeenCalled();
});
it('preserves owner-scoped deletion of ordinary chats', async () => {
  expect(await deleteWorkspaceSession('chat-a')).toEqual({ deleted: true });
  expect(mocks.remove).toHaveBeenCalledWith('chat-a', 'owner-a');
});
it('reports a conversation the owner does not have as not deleted', async () => {
  mocks.locked.mockReturnValueOnce([]);
  expect(await deleteWorkspaceSession('chat-b')).toEqual({ deleted: false });
  expect(mocks.remove).not.toHaveBeenCalled();
});
