import { describe, expect, it, vi } from 'vitest';
import { requireContextOwner } from '@/lib/server/identity/resolve';
import { usageOwner, withUsageOwner } from '@/lib/server/usage-context';

vi.mock('@/lib/server/identity/resolve', () => ({
  requireContextOwner: vi.fn(async () => ({ ownerId: 'request-owner' })),
}));

describe('usage identity', () => {
  it('resolves request identity on the server', async () => {
    expect(await usageOwner()).toBe('request-owner');
  });

  it('keeps work without an authenticated request unattributed', async () => {
    vi.mocked(requireContextOwner).mockRejectedValueOnce(new Error('No request'));
    expect(await usageOwner()).toBeUndefined();
  });

  it('isolates overlapping background tasks and restores the caller scope', async () => {
    const owners = await Promise.all(
      ['owner-a', 'owner-b'].map((owner) =>
        withUsageOwner(owner, async () => {
          await Promise.resolve();
          return usageOwner();
        }),
      ),
    );
    expect(owners).toEqual(['owner-a', 'owner-b']);
    expect(await usageOwner()).toBe('request-owner');
  });
});
