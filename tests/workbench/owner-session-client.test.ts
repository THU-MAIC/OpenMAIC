import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnerNotificationsWatch } from '@/lib/owner-notifications-client';
import { OwnerSessionClient } from '@/lib/workbench/owner-session-client';
import type { ProHomeSessionItem } from '@/lib/workbench/pro-home-data';

/** Notifications that never say anything. */
const quiet: OwnerNotificationsWatch = { live: () => true, close: () => {} };

function row(status: ProHomeSessionItem['status'], updatedAt: number): ProHomeSessionItem {
  return {
    id: 'session-1',
    stageId: 'course-1',
    prompt: 'Build a course',
    status,
    createdAt: 100,
    updatedAt,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
function titleClient(fetchSessions: () => Promise<ProHomeSessionItem[]>) {
  const updates: (readonly ProHomeSessionItem[])[] = [];
  const client = new OwnerSessionClient({
    fetchSessions,
    watch: () => quiet,
    onSessions: (sessions) => updates.push(sessions),
    onState: vi.fn(),
  });
  return { client, updates };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('owner session client', () => {
  it('publishes its list newest-first, whatever order the API answered in', async () => {
    // The rail renders in this order, so the contract is the client's own, not a
    // consumer's. (The course-chat bootstrap used to read it to find "the session
    // that owns this course"; that matching is gone — the panes are independent.)
    const old = { ...row('succeeded', 200), id: 'session-old' };
    const recent = { ...row('succeeded', 500), id: 'session-recent' };
    const published: ProHomeSessionItem[][] = [];
    const client = new OwnerSessionClient({
      fetchSessions: vi.fn(async () => [old, recent]),
      watch: () => quiet,
      onSessions: (sessions) => published.push([...sessions]),
      onState: vi.fn(),
    });

    client.start();
    await flushPromises();

    expect(published.at(-1)?.map((session) => session.id)).toEqual([
      'session-recent',
      'session-old',
    ]);
    client.stop();
  });

  it('exposes an unconfirmed clear without confusing it with absence', () => {
    const client = new OwnerSessionClient({
      fetchSessions: vi.fn(async () => []),
      watch: () => quiet,
      onSessions: vi.fn(),
      onState: vi.fn(),
    });

    expect(client.getUnconfirmedSessionTitle('session-1')).toBeNull();
    client.updateSessionTitle('session-1', null, false);
    expect(client.getUnconfirmedSessionTitle('session-1')).toEqual({ title: null });
  });

  it.each([
    { name: 'rename', title: 'New title' },
    { name: 'clear', title: null },
  ])(
    'keeps a local title $name over an older in-flight snapshot when the queued repair fails',
    async ({ title }) => {
      const oldSnapshot = deferred<ProHomeSessionItem[]>();
      const fetchSessions = vi
        .fn<() => Promise<ProHomeSessionItem[]>>()
        .mockResolvedValueOnce([{ ...row('succeeded', 100), title: 'Old title' }])
        .mockReturnValueOnce(oldSnapshot.promise)
        .mockRejectedValueOnce(new Error('queued repair failed'));
      const updates: (readonly ProHomeSessionItem[])[] = [];
      const client = new OwnerSessionClient({
        fetchSessions,
        watch: () => quiet,
        onSessions: (sessions) => updates.push(sessions),
        onState: vi.fn(),
      });

      client.start();
      await flushPromises();
      client.requestFullFetch();
      const revision = client.updateSessionTitle('session-1', title, false);
      client.requestFullFetch();
      oldSnapshot.resolve([{ ...row('succeeded', 150), title: 'Old title' }]);
      await flushPromises();

      expect(fetchSessions).toHaveBeenCalledTimes(3);
      expect(updates.at(-1)?.[0]?.title).toBe(title);
      expect(client.isSessionTitleRevisionCurrent('session-1', revision)).toBe(true);
      client.stop();
    },
  );

  it('keeps a pending title over a snapshot started before its rename settled', async () => {
    const snapshot = deferred<ProHomeSessionItem[]>();
    const fetchSessions = vi
      .fn<() => Promise<ProHomeSessionItem[]>>()
      .mockResolvedValueOnce([{ ...row('succeeded', 100), title: 'Old title' }])
      .mockReturnValueOnce(snapshot.promise);
    const { client, updates } = titleClient(fetchSessions);

    client.start();
    await flushPromises();
    const revision = client.updateSessionTitle('session-1', 'Pending title', false);
    client.requestFullFetch();
    snapshot.resolve([{ ...row('succeeded', 200), title: 'Snapshot title' }]);
    await flushPromises();

    expect(updates.at(-1)?.[0]?.title).toBe('Pending title');
    expect(client.isSessionTitleRevisionCurrent('session-1', revision)).toBe(true);
    client.stop();
  });

  it.each([
    { name: 'different title', local: 'Local title', snapshot: 'Other tab title' },
    { name: 'equal clear', local: null, snapshot: null },
  ])(
    'lets a snapshot begun after a settled $name become authoritative',
    async ({ local, snapshot }) => {
      const reconciliation = deferred<ProHomeSessionItem[]>();
      const fetchSessions = vi
        .fn<() => Promise<ProHomeSessionItem[]>>()
        .mockResolvedValueOnce([{ ...row('succeeded', 100), title: 'Old title' }])
        .mockReturnValueOnce(reconciliation.promise);
      const updates: (readonly ProHomeSessionItem[])[] = [];
      const client = new OwnerSessionClient({
        fetchSessions,
        watch: () => quiet,
        onSessions: (sessions) => updates.push(sessions),
        onState: vi.fn(),
      });

      client.start();
      await flushPromises();
      client.updateSessionTitle('session-1', local, false);
      const settledRevision = client.updateSessionTitle('session-1', local, true);
      client.requestFullFetch();
      reconciliation.resolve([{ ...row('succeeded', 200), title: snapshot }]);
      await flushPromises();

      expect(updates.at(-1)?.[0]?.title).toBe(snapshot);
      expect(client.isSessionTitleRevisionCurrent('session-1', settledRevision)).toBe(false);
      client.stop();
    },
  );

  it('retires a settled title when an authoritative snapshot omits the session', async () => {
    const fetchSessions = vi
      .fn<() => Promise<ProHomeSessionItem[]>>()
      .mockResolvedValueOnce([{ ...row('succeeded', 100), title: 'Old title' }])
      .mockResolvedValueOnce([]);
    const client = new OwnerSessionClient({
      fetchSessions,
      watch: () => quiet,
      onSessions: vi.fn(),
      onState: vi.fn(),
    });

    client.start();
    await flushPromises();
    const revision = client.updateSessionTitle('session-1', 'Stored title', true);
    client.requestFullFetch();
    await flushPromises();

    expect(client.getUnconfirmedSessionTitle('session-1')).toBeNull();
    expect(client.isSessionTitleRevisionCurrent('session-1', revision)).toBe(false);
    client.stop();
  });

  it('keeps the settled result over a snapshot that began while its rename was pending', async () => {
    const reconciliation = deferred<ProHomeSessionItem[]>();
    const fetchSessions = vi
      .fn<() => Promise<ProHomeSessionItem[]>>()
      .mockResolvedValueOnce([{ ...row('succeeded', 100), title: 'Old title' }])
      .mockReturnValueOnce(reconciliation.promise);
    const updates: (readonly ProHomeSessionItem[])[] = [];
    const client = new OwnerSessionClient({
      fetchSessions,
      watch: () => quiet,
      onSessions: (sessions) => updates.push(sessions),
      onState: vi.fn(),
    });

    client.start();
    await flushPromises();
    client.updateSessionTitle('session-1', 'Local title', false);
    client.requestFullFetch();
    const settledRevision = client.updateSessionTitle('session-1', 'Stored title', true);
    reconciliation.resolve([{ ...row('succeeded', 200), title: 'Old title' }]);
    await flushPromises();

    expect(updates.at(-1)?.[0]?.title).toBe('Stored title');
    expect(client.isSessionTitleRevisionCurrent('session-1', settledRevision)).toBe(true);
    client.stop();
  });

  it('does not restart a pending fetch when an in-flight fetch settles after stop', async () => {
    const inFlight = deferred<ProHomeSessionItem[]>();
    const fetchSessions = vi
      .fn<() => Promise<ProHomeSessionItem[]>>()
      .mockReturnValue(inFlight.promise);
    const onSessions = vi.fn();
    const client = new OwnerSessionClient({
      fetchSessions,
      watch: () => quiet,
      onSessions,
      onState: vi.fn(),
    });

    client.start();
    client.requestFullFetch();
    client.stop();
    inFlight.resolve([row('succeeded', 500)]);
    await flushPromises();

    expect.soft(fetchSessions).toHaveBeenCalledTimes(1);
    expect.soft(onSessions).not.toHaveBeenCalled();
  });

  it('makes one steady-state full request per minute with per-tab jitter', async () => {
    vi.useFakeTimers();
    const fetchSessions = vi.fn(async () => [row('running', 200)]);
    const client = new OwnerSessionClient({
      fetchSessions,
      watch: () => quiet,
      onSessions: vi.fn(),
      onState: vi.fn(),
      random: () => 0.5,
    });
    client.start();
    await flushPromises();
    expect(fetchSessions).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(67_499);
    expect(fetchSessions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchSessions).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * 67_500);
    expect(fetchSessions).toHaveBeenCalledTimes(4);
    client.stop();
  });

  describe('notifications', () => {
    type Handlers = Parameters<
      typeof import('@/lib/owner-notifications-client').watchOwnerNotifications
    >[0];

    function notified(...lists: (ProHomeSessionItem[] | Error)[]) {
      const heard: { handlers?: Handlers; closed: boolean } = { closed: false };
      const fetchSessions = vi.fn(async () => {
        const list = lists.length > 1 ? lists.shift()! : lists[0]!;
        if (list instanceof Error) throw list;
        return list;
      });
      const published: string[][] = [];
      const states: string[] = [];
      const client = new OwnerSessionClient({
        fetchSessions,
        watch: (handlers) => {
          heard.handlers = handlers;
          return { live: () => true, close: () => void (heard.closed = true) };
        },
        onSessions: (sessions) => published.push(sessions.map(({ id }) => id)),
        onState: (state) => states.push(state),
      });
      return { client, heard, fetchSessions, published, states };
    }

    it('reads the list when a conversation is named, and not for other resources', async () => {
      const { client, heard, fetchSessions } = notified([row('running', 200)]);
      client.start();
      await flushPromises();
      heard.handlers!.onChange({ type: 'course', id: 'c1' }, 3);
      await flushPromises();
      expect(fetchSessions).toHaveBeenCalledTimes(1);
      heard.handlers!.onChange({ type: 'session', id: 'session-1' }, 3);
      await flushPromises();
      expect(fetchSessions).toHaveBeenCalledTimes(2);
      client.stop();
      expect(heard.closed).toBe(true);
    });

    it('reads once more after a burst of them, not once for each', async () => {
      const { client, heard, fetchSessions } = notified([row('running', 200)]);
      client.start();
      for (let seq = 1; seq <= 5; seq += 1) {
        heard.handlers!.onChange({ type: 'session', id: 'session-1' }, seq);
      }
      await flushPromises();
      await flushPromises();
      expect(fetchSessions).toHaveBeenCalledTimes(2);
      client.stop();
    });

    it('shows the list of whoever the stream comes back for, and nothing of the one before', async () => {
      const { client, heard, published } = notified(
        [{ ...row('succeeded', 200), id: 'guest' }],
        [{ ...row('succeeded', 300), id: 'account' }],
      );
      client.start();
      await flushPromises();
      heard.handlers!.onCaughtUp();
      await flushPromises();
      expect(published).toEqual([['guest'], ['account']]);
      client.stop();
    });

    it('keeps the rows when a read fails, and reads again once the stream is back', async () => {
      const { client, heard, published, states } = notified(
        [row('running', 200)],
        new Error('offline'),
        [row('succeeded', 300)],
      );
      client.start();
      await flushPromises();
      heard.handlers!.onCaughtUp();
      await flushPromises();
      expect(published).toHaveLength(1);
      expect(states.at(-1)).toBe('error');
      heard.handlers!.onCaughtUp();
      await flushPromises();
      expect(published).toHaveLength(2);
      expect(states.at(-1)).toBe('ready');
      client.stop();
    });
  });
});
