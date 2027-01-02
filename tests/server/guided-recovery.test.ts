import { afterEach, expect, it, vi } from 'vitest';
import { startGuidedRecovery } from '@/lib/server/guided-study/worker';

const queue = vi.hoisted(() => ({ ids: [] as string[], notify: () => {} }));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  subscribeAgentEventWakeup: (_route: unknown, notify: () => void) => {
    queue.notify = notify;
    return () => {};
  },
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));
vi.mock('@/lib/server/guided-study/store', () => ({
  listPendingGuidedStudies: async (_pool: unknown, limit: number) =>
    queue.ids.splice(0, limit).map((id) => ({ ownerId: 'owner', id })),
}));
vi.mock('@/lib/server/guided-study/attachments', () => ({ releaseDeletedStudyFiles: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

it('starts newly notified studies while a slow study runs and refills the eight slots', async () => {
  vi.stubEnv('DATABASE_URL', 'fixture');
  const slow = Promise.withResolvers<void>();
  const rest = Promise.withResolvers<void>();
  const started: string[] = [];
  queue.ids = ['slow'];
  const schedule = startGuidedRecovery(async (_owner, id) => {
    started.push(id);
    await (id === 'slow' ? slow.promise : rest.promise);
  })!;
  try {
    await vi.waitFor(() => expect(started).toEqual(['slow']));
    queue.ids.push('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
    queue.notify();
    await vi.waitFor(() => expect(started).toEqual(['slow', 'a', 'b', 'c', 'd', 'e', 'f', 'g']));
    slow.resolve();
    await vi.waitFor(() => expect(started.at(-1)).toBe('h'));
  } finally {
    await schedule.stop();
    slow.resolve();
    rest.resolve();
  }
});
