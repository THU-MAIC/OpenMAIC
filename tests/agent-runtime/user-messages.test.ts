import type { PersistedAgentSessionEvent } from '@openmaic/storage';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentMessageLogReader,
  listAgentUserMessages,
  readAgentMessageLog,
} from '@/lib/server/agent-runtime/user-messages';

describe('readAgentMessageLog', () => {
  it('replays recovery boundaries across pages without losing user message context', async () => {
    const events: PersistedAgentSessionEvent[] = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1,
      ts: 1,
      attempt: 1,
      type: 'trace',
      data: {},
    }));
    events.push(
      {
        id: 501,
        ts: 2,
        attempt: 1,
        type: 'skill_detached',
        data: { skillName: 'my-method', throughMessageSeq: 42 },
      },
      {
        id: 502,
        ts: 3,
        attempt: 0,
        type: 'user_message',
        data: {
          text: '/my-method new selection',
          delivery: 'follow_up',
          materials: [],
          elementRefs: [{ id: 'element-1' }],
          courseRefs: [{ id: 'course-1' }],
          locale: 'zh-CN',
        },
      },
    );
    const store = {
      readEventsAfter: vi.fn(async (_id: string, after: number, limit = 500) =>
        events.filter((event) => event.id > after).slice(0, limit),
      ),
      listUserMessages: vi.fn(async () => []),
    };
    const log = await readAgentMessageLog(store, 'session-1');
    expect(log.detachedSkills).toEqual([{ skillName: 'my-method', throughMessageSeq: 42 }]);
    expect(log.messages).toEqual([
      {
        seq: 502,
        ts: 3,
        text: '/my-method new selection',
        delivery: 'follow_up',
        materials: [],
        elementRefs: [{ id: 'element-1' }],
        courseRefs: [{ id: 'course-1' }],
        locale: 'zh-CN',
      },
    ]);
    expect(store.readEventsAfter).toHaveBeenNthCalledWith(2, 'session-1', 500, 500);
    expect(await listAgentUserMessages(store, 'session-1')).toEqual(log.messages);
    expect(store.listUserMessages).not.toHaveBeenCalled();
  });

  it('supersedes only the stopped PBL opening when a newer input arrives', async () => {
    const events: PersistedAgentSessionEvent[] = [
      {
        id: 1,
        ts: 1,
        attempt: 0,
        type: 'user_message',
        data: { text: 'Host opening', pblOpening: true },
      },
      { id: 2, ts: 2, attempt: 0, type: 'pbl_opening_paused', data: { inputSeq: 1 } },
    ];
    const store = { readEventsAfter: async () => events, listUserMessages: async () => [] };
    const inputs = async (session: string) =>
      (await listAgentUserMessages(store, session)).map((x) => x.text);
    expect(await inputs('pbl-role-1')).toEqual(['Host opening']);
    events.push({
      id: 3,
      ts: 3,
      attempt: 0,
      type: 'user_message',
      data: { text: 'Why use a list?' },
    });
    expect(await inputs('pbl-role-1')).toEqual(['Why use a list?']);
    expect(await inputs('ordinary-session')).toEqual(['Host opening', 'Why use a list?']);
  });

  it('ignores malformed recovery receipts', async () => {
    const data = [
      null,
      [],
      {},
      { skillName: 'my-method', throughMessageSeq: -1 },
      { skillName: 'my-method', throughMessageSeq: 1.5 },
    ];
    const store = {
      readEventsAfter: vi.fn(async () =>
        data.map((value, i) => ({
          id: i + 1,
          ts: 1,
          attempt: 1,
          type: 'skill_detached',
          data: value,
        })),
      ),
      listUserMessages: vi.fn(async () => []),
    };
    expect(await readAgentMessageLog(store, 'session-1')).toEqual({
      messages: [],
      detachedSkills: [],
    });
  });

  it.each(['session_start', 'session_resumed', 'session_end', 'session_interrupted'])(
    'does not mistake a follow-up after %s for a durable opener',
    async (type) => {
      const store = {
        readEventsAfter: vi.fn(async () => [
          { id: 1, ts: 1, attempt: 1, type, data: {} },
          { id: 2, ts: 2, attempt: 0, type: 'user_message', data: { text: 'new selection' } },
        ]),
        listUserMessages: vi.fn(async () => []),
      };
      expect(await readAgentMessageLog(store, 'session-1')).not.toHaveProperty('openingMessageSeq');
      store.readEventsAfter.mockResolvedValue([
        { id: 1, ts: 1, attempt: 0, type: 'user_message', data: { text: 'opening context' } },
        { id: 2, ts: 2, attempt: 1, type, data: {} },
      ]);
      expect(await readAgentMessageLog(store, 'session-1')).toHaveProperty('openingMessageSeq', 1);
    },
  );

  it('reports the interruption reason only when the log ENDS on that interruption', async () => {
    const store = (events: PersistedAgentSessionEvent[]) => ({
      readEventsAfter: vi.fn(async (_id: string, after: number) =>
        events.filter((event) => event.id > after),
      ),
      listUserMessages: vi.fn(async () => []),
    });
    const boundary = (id: number, type: string, data: Record<string, unknown> = {}) => ({
      id,
      ts: id,
      attempt: 1,
      type,
      data,
    });

    // A clean step-boundary handoff is the last thing written: the next claim
    // resumes it silently.
    expect(
      await readAgentMessageLog(
        store([
          boundary(1, 'session_start', { prompt: 'p' }),
          boundary(2, 'session_interrupted', { reason: 'clean handoff' }),
        ]),
        'session-1',
      ),
    ).toHaveProperty('lastInterruptedReason', 'clean handoff');

    // A forced handoff keeps its own reason; the runner only special-cases the
    // clean one.
    expect(
      await readAgentMessageLog(
        store([boundary(1, 'session_interrupted', { reason: 'runner shutdown' })]),
        'session-1',
      ),
    ).toHaveProperty('lastInterruptedReason', 'runner shutdown');

    // A crash leaves NO event: the dead run's own `session_resumed` is the last
    // boundary, so an OLDER clean handoff must not be mistaken for this one.
    expect(
      await readAgentMessageLog(
        store([
          boundary(1, 'session_interrupted', { reason: 'clean handoff' }),
          boundary(2, 'session_resumed', { reason: 'clean_handoff' }),
          boundary(3, 'user_message', { text: 'another turn' }),
        ]),
        'session-1',
      ),
    ).not.toHaveProperty('lastInterruptedReason');

    // The same for a run that ended and then started another run.
    expect(
      await readAgentMessageLog(
        store([
          boundary(1, 'session_interrupted', { reason: 'clean handoff' }),
          boundary(2, 'session_end', { status: 'succeeded' }),
          boundary(3, 'session_start', { prompt: 'p' }),
        ]),
        'session-1',
      ),
    ).not.toHaveProperty('lastInterruptedReason');

    // An interruption without a reason is not a clean handoff.
    expect(
      await readAgentMessageLog(store([boundary(1, 'session_interrupted', {})]), 'session-1'),
    ).not.toHaveProperty('lastInterruptedReason');
  });
});

describe('AgentMessageLogReader', () => {
  type Event = PersistedAgentSessionEvent;
  /** A log that grows, read the way the store reads it. */
  const storeOf = (events: Event[]) => ({
    readEventsAfter: vi.fn(async (_id: string, after: number, limit = 500) =>
      events.filter((event) => event.id > after).slice(0, limit),
    ),
    listUserMessages: vi.fn(async () => []),
  });
  const event = (id: number, type: string, data: unknown = {}): Event => ({
    id,
    ts: id,
    attempt: 1,
    type,
    data,
  });

  /** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  /** A log mixing every event the reader interprets with ones it must ignore. */
  const randomLog = (random: () => number, length: number): Event[] => {
    const pick = <T>(...values: T[]): T => values[Math.floor(random() * values.length)]!;
    const events: Event[] = [];
    let seq = 0;
    let lastInput = 0;
    const input = (data: Record<string, unknown>) => {
      lastInput = seq;
      return event(seq, 'user_message', { text: `input ${seq}`, delivery: 'steer', ...data });
    };
    const make: Array<() => Event> = [
      () => input({}),
      () => input({ pblOpening: true }),
      () =>
        input({
          materials: [{ materialId: `m${seq}` }],
          elementRefs: [{ id: `e${seq}` }],
          courseRefs: [{ id: `c${seq}` }],
          locale: pick<unknown>('zh-CN', 'en-US', '', 7),
          pblUiLocale: pick<unknown>('zh-CN', undefined),
          pblRepairEvaluationId: pick('receipt', undefined),
        }),
      () =>
        event(seq, 'pbl_opening_paused', { inputSeq: pick<unknown>(lastInput, lastInput, 'bad') }),
      () => event(seq, 'pbl_opening_resumed', { reconnected: pick(true, false) }),
      () =>
        event(seq, 'pbl_turn_retried', {
          pblContinueInputId: pick(lastInput, lastInput, -1),
          pblContinueReplyId: pick('reply', 'reply', undefined),
          previousStatus: pick('failed', 'cancelled', 'succeeded'),
        }),
      () => event(seq, 'session_start'),
      () => event(seq, 'session_resumed', { reason: pick('follow_up', undefined) }),
      () => event(seq, 'session_end', { status: 'succeeded' }),
      () => event(seq, 'session_interrupted', { reason: pick('clean handoff', undefined) }),
      () =>
        event(seq, 'skill_detached', {
          skillName: pick('method', 'other', undefined),
          throughMessageSeq: pick(lastInput, lastInput, -1, 1.5),
        }),
      () => event(seq, 'message_update', pick<unknown>({ text: 'x' }, null, ['x'])),
    ];
    while (events.length < length) {
      // Gaps stand for the streamed updates a finished message prunes.
      seq += pick(1, 1, 1, 4);
      events.push(pick(...make)());
    }
    return events;
  };

  it.each([
    ['an ordinary session', 'session-1'],
    ['a teaching session', 'pbl-role-study-assistant'],
  ])('matches a full read after every partial one, for %s', async (_name, sessionId) => {
    const seen = new Set<string>();
    // Many short logs for the event orders, and one long enough to span pages.
    for (const [seed, length] of [
      ...Array.from({ length: 60 }, (_, i) => [i + 1, 40] as const),
      [1_000, 1_300] as const,
    ]) {
      const random = seeded(seed);
      const events = randomLog(random, length);
      const visible: Event[] = [];
      const reader = new AgentMessageLogReader(storeOf(visible), sessionId);
      const handedOut: Array<[actual: unknown, asReturned: unknown]> = [];
      while (visible.length < events.length) {
        const step = 1 + Math.floor(random() * (length / 8));
        visible.push(...events.slice(visible.length, visible.length + step));
        const log = await reader.refresh();
        expect(log).toEqual(await readAgentMessageLog(storeOf(visible), sessionId));
        handedOut.push([log, structuredClone(log)]);
        for (const key of [log, ...log.messages].flatMap(Object.keys)) seen.add(key);
      }
      // What an earlier read returned stays as it was when it was returned.
      for (const [actual, asReturned] of handedOut) expect(actual).toEqual(asReturned);
    }
    // The random logs really reach the states that later events rewrite.
    expect([...seen]).toEqual(
      expect.arrayContaining(['openingMessageSeq', 'lastInterruptedReason', 'courseRefs']),
    );
    const teachingOnly = ['pblContinuation', 'pblResumingOpening', 'pblReconnectedOpening'];
    for (const key of teachingOnly) expect(seen.has(key)).toBe(sessionId.startsWith('pbl-role-'));
  });

  it('reads each event once across refreshes', async () => {
    const events = Array.from({ length: 1_200 }, (_, i) => event(i + 1, 'trace'));
    const store = storeOf(events);
    const reader = new AgentMessageLogReader(store, 'session-1');
    await reader.refresh();
    store.readEventsAfter.mockClear();
    events.push(event(1_201, 'user_message', { text: 'hello' }));
    expect((await reader.refresh()).messages.map((message) => message.text)).toEqual(['hello']);
    expect((await reader.refresh()).messages.map((message) => message.text)).toEqual(['hello']);
    expect(store.readEventsAfter.mock.calls.map((call) => call[1])).toEqual([1_200, 1_201]);
  });

  it('continues from the last page it read when a later page fails', async () => {
    const events = Array.from({ length: 1_100 }, (_, i) =>
      event(i + 1, i % 100 === 0 ? 'user_message' : 'trace', { text: `input ${i + 1}` }),
    );
    const store = storeOf(events);
    const reader = new AgentMessageLogReader(store, 'session-1');
    const read = store.readEventsAfter.getMockImplementation()!;
    store.readEventsAfter.mockImplementationOnce(read).mockRejectedValueOnce(new Error('gone'));
    await expect(reader.refresh()).rejects.toThrow('gone');
    store.readEventsAfter.mockClear();
    expect(await reader.refresh()).toEqual(await readAgentMessageLog(storeOf(events), 'session-1'));
    expect(store.readEventsAfter.mock.calls.map((call) => call[1])).toEqual([500, 1_000]);
  });

  it('counts an event once when refreshes overlap', async () => {
    const events = Array.from({ length: 700 }, (_, i) =>
      event(i + 1, i % 50 === 0 ? 'user_message' : 'trace', { text: `input ${i + 1}` }),
    );
    const reader = new AgentMessageLogReader(storeOf(events), 'session-1');
    const full = await readAgentMessageLog(storeOf(events), 'session-1');
    expect(await Promise.all([reader.refresh(), reader.refresh()])).toEqual([full, full]);
  });

  it('keeps its own state apart from what a caller does with a returned log', async () => {
    const events = [
      event(1, 'user_message', { text: 'one' }),
      event(2, 'skill_detached', { skillName: 'method', throughMessageSeq: 1 }),
    ];
    const reader = new AgentMessageLogReader(storeOf(events), 'session-1');
    const log = await reader.refresh();
    log.messages.pop();
    log.detachedSkills.push({ skillName: 'other', throughMessageSeq: 2 });
    expect(await reader.refresh()).toEqual(await readAgentMessageLog(storeOf(events), 'session-1'));
  });

  it('falls back to the message projection when the store has no event reads', async () => {
    const listUserMessages = vi
      .fn()
      .mockResolvedValueOnce([{ seq: 1 }])
      .mockResolvedValueOnce([{ seq: 1 }, { seq: 2 }]);
    const reader = new AgentMessageLogReader({ listUserMessages } as never, 'session-1');
    expect(await reader.refresh()).toEqual({ messages: [{ seq: 1 }], detachedSkills: [] });
    expect((await reader.refresh()).messages).toEqual([{ seq: 1 }, { seq: 2 }]);
  });
});
