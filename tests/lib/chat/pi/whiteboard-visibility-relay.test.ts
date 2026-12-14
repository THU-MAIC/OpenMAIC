import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relayVisibility } from '@/lib/chat/pi/whiteboard-visibility-relay';

const { client, pool } = vi.hoisted(() => {
  const client = { query: vi.fn(), release: vi.fn() };
  return {
    client,
    pool: {
      totalCount: 1,
      idleCount: 1,
      waitingCount: 1,
      options: { max: 8 },
      connect: vi.fn(async () => client),
    },
  };
});
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool }),
}));
const reply = {
  queryId: 'a'.repeat(21),
  stageId: 'sample-stage',
  learnerKey: 'sample-owner',
  visibility: 'open',
} as const;
function send() {
  return relayVisibility(reply, new AbortController().signal);
}
describe('visibility publisher', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'postgres://localhost/example');
    vi.clearAllMocks();
    pool.totalCount = 1;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  it('uses spare capacity and sends only a scoped opaque value', async () => {
    expect(await send()).toBe(true);
    const calls = client.query.mock.calls;
    expect(calls.map(([q]) => q.text)).toEqual([
      expect.stringContaining('SET LOCAL statement_timeout'),
      'SELECT pg_notify($1, $2)',
      'COMMIT',
    ]);
    const message = JSON.parse(calls[1][0].values[1]);
    expect(message).toEqual({
      kind: 'wb-visibility-v1',
      token: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(client.release).toHaveBeenCalledWith(false);
  });
  it('bounds repeated local misses before checkout and restores capacity after the window', async () => {
    vi.useFakeTimers();
    const prefix = 'x'.repeat(128);
    const attempt = (suffix: string, index: number) =>
      relayVisibility(
        { ...reply, learnerKey: prefix + suffix, queryId: String(index).padStart(21, '0') },
        new AbortController().signal,
      );
    for (let i = 0; i < 12; i++) expect(await attempt('a', i)).toBe(true);
    expect(await attempt('a', 12)).toBe(false);
    expect(pool.connect).toHaveBeenCalledTimes(12);
    expect(await attempt('b', 13)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await attempt('a', 14)).toBe(true);
  });

  it('skips a saturated pool and discards a client on failed publication', async () => {
    pool.totalCount = 8;
    expect(await send()).toBe(false);
    expect(pool.connect).not.toHaveBeenCalled();
    pool.totalCount = 1;
    client.query.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('disconnected'));
    expect(await send()).toBe(false);
    expect(client.release).toHaveBeenCalledWith(true);
  });
  it('holds the limit through late checkouts and never publishes after expiry', async () => {
    vi.useFakeTimers();
    let resolve!: (c: typeof client) => void;
    const checkout = new Promise<typeof client>((r) => {
      resolve = r;
    });
    pool.connect.mockReturnValueOnce(checkout).mockReturnValueOnce(checkout);
    const both = Promise.all([send(), send()]);
    await Promise.resolve();
    expect(pool.connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await both).toEqual([false, false]);
    expect(await send()).toBe(false);
    expect(pool.connect).toHaveBeenCalledTimes(2);
    resolve(client);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.release).toHaveBeenCalledTimes(2);
    expect(client.query).not.toHaveBeenCalled();
    expect(await send()).toBe(true);
  });
});
