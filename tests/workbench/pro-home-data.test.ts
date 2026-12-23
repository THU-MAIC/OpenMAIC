import { describe, expect, it } from 'vitest';
import {
  newestFirst,
  reconcileAttachedSessionStatus,
  relativeBucket,
  runningSessionStageIds,
  sessionRowMark,
  type ProHomeSessionItem,
} from '@/lib/workbench/pro-home-data';

const session = (id: string, overrides: Partial<ProHomeSessionItem> = {}): ProHomeSessionItem => ({
  id,
  stageId: `course-${id}`,
  prompt: `${id} prompt`,
  status: 'running',
  createdAt: 100,
  updatedAt: 200,
  ...overrides,
});

describe('Pro workspace home data projection', () => {
  it('sorts a copied list by most recent activity', () => {
    const source = [
      { id: 'old', createdAt: 100, updatedAt: 200 },
      { id: 'new', createdAt: 300, updatedAt: 400 },
      { id: 'middle', createdAt: 250, updatedAt: 300 },
    ];

    expect(newestFirst(source).map((item) => item.id)).toEqual(['new', 'middle', 'old']);
    expect(source.map((item) => item.id)).toEqual(['old', 'new', 'middle']);
  });

  it('falls back to createdAt for malformed or missing updatedAt values', () => {
    expect(
      newestFirst([
        { id: 'missing', createdAt: 500 },
        { id: 'invalid', createdAt: 300, updatedAt: Number.NaN },
        { id: 'valid', createdAt: 100, updatedAt: 400 },
      ]).map((item) => item.id),
    ).toEqual(['missing', 'valid', 'invalid']);
  });

  it('settles only the attached row from the live conversation fold', () => {
    const sessions: ProHomeSessionItem[] = [
      {
        id: 'active',
        stageId: 'course-active',
        prompt: 'active prompt',
        status: 'running',
        createdAt: 100,
        updatedAt: 200,
      },
      {
        id: 'other-tab',
        stageId: 'course-other',
        prompt: 'other prompt',
        status: 'running',
        createdAt: 90,
        updatedAt: 190,
      },
    ];

    const reconciled = reconcileAttachedSessionStatus(sessions, {
      paneId: 'active',
      attachedId: 'active',
      status: 'succeeded',
    });

    expect(reconciled).not.toBe(sessions);
    expect(reconciled[0]).toEqual({ ...sessions[0], status: 'succeeded' });
    expect(reconciled[1]).toBe(sessions[1]);
    expect(sessions[0]?.status).toBe('running');

    const restarted = reconcileAttachedSessionStatus(reconciled, {
      paneId: 'active',
      attachedId: 'active',
      status: 'running',
    });
    expect(restarted[0]?.status).toBe('running');
    expect(restarted[1]).toBe(sessions[1]);

    expect(runningSessionStageIds(reconciled)).toEqual(new Set(['course-other']));
    expect(runningSessionStageIds(restarted)).toEqual(new Set(['course-active', 'course-other']));
  });

  it('keeps genuine live and cross-session states untouched during bootstrap', () => {
    const sessions: ProHomeSessionItem[] = [
      {
        id: 'active',
        stageId: 'course-active',
        prompt: 'active prompt',
        status: 'running',
        createdAt: 100,
        updatedAt: 200,
      },
    ];

    expect(
      reconcileAttachedSessionStatus(sessions, {
        paneId: 'active',
        attachedId: 'active',
        status: 'connecting',
      }),
    ).toBe(sessions);
    const queuedFollowUp = [{ ...sessions[0]!, status: 'queued' as const, updatedAt: 400 }];
    expect(
      reconcileAttachedSessionStatus(queuedFollowUp, {
        paneId: 'active',
        attachedId: 'active',
        status: 'succeeded',
        pendingWork: true,
      }),
    ).toBe(queuedFollowUp);
    expect(
      reconcileAttachedSessionStatus([{ ...sessions[0]!, status: 'running' }], {
        paneId: 'active',
        attachedId: 'active',
        status: 'succeeded',
      }),
    ).toEqual([{ ...sessions[0]!, status: 'succeeded' }]);
    expect(
      reconcileAttachedSessionStatus(sessions, {
        paneId: 'new-pane',
        attachedId: 'previous-pane',
        status: 'succeeded',
      }),
    ).toBe(sessions);
    expect(
      reconcileAttachedSessionStatus(sessions, {
        paneId: 'active',
        attachedId: 'active',
        status: 'succeeded',
        connected: false,
      }),
    ).toBe(sessions);
    expect(
      reconcileAttachedSessionStatus(sessions, {
        paneId: 'active',
        attachedId: 'active',
        status: 'running',
      }),
    ).toBe(sessions);
  });
});

describe('sidebar relative timestamps', () => {
  const now = Date.UTC(2026, 0, 10, 12, 0, 0);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  it('buckets by the largest unit that still reads as recent', () => {
    expect(relativeBucket(now - 30_000, now)).toEqual({ unit: 'now' });
    expect(relativeBucket(now - 5 * minute, now)).toEqual({ unit: 'minutes', count: 5 });
    expect(relativeBucket(now - 3 * hour, now)).toEqual({ unit: 'hours', count: 3 });
    expect(relativeBucket(now - 2 * day, now)).toEqual({ unit: 'days', count: 2 });
  });

  it('falls back to an absolute date past a week', () => {
    const old = now - 30 * day;
    expect(relativeBucket(old, now)).toEqual({ unit: 'date', at: old });
  });

  it('reads a future-skewed clock as now rather than a negative age', () => {
    expect(relativeBucket(now + 5 * minute, now)).toEqual({ unit: 'now' });
  });

  it('says nothing for a missing or nonsensical timestamp', () => {
    expect(relativeBucket(0, now)).toBeNull();
    expect(relativeBucket(Number.NaN, now)).toBeNull();
    expect(relativeBucket(-1, now)).toBeNull();
  });
});

describe('awaiting an answer', () => {
  it('overlays the attached fold: a fresh question marks the row, an answer clears it at once', () => {
    const rows = [session('a', { status: 'running' }), session('b', { status: 'succeeded' })];
    const attached = { paneId: 'a', attachedId: 'a' } as const;

    // The question card and session_end reach the fold before the list.
    const asked = reconcileAttachedSessionStatus(rows, {
      ...attached,
      status: 'succeeded',
      awaitingAnswer: true,
    });
    expect(asked[0]).toMatchObject({ status: 'succeeded', awaitingAnswer: true });
    expect(asked[1]).toBe(rows[1]);

    // Same fold, same answer: nothing to change.
    expect(
      reconcileAttachedSessionStatus(asked, {
        ...attached,
        status: 'succeeded',
        awaitingAnswer: true,
      }),
    ).toBe(asked);

    // The teacher answers in the chat: the card is answered before any run starts.
    const answered = reconcileAttachedSessionStatus(asked, {
      ...attached,
      status: 'succeeded',
      awaitingAnswer: false,
    });
    expect(answered[0]?.status).toBe('succeeded');
    expect(answered[0]).not.toHaveProperty('awaitingAnswer');
  });

  it('keeps the row’s own flag while the fold has no verdict, and clears it under a live fold', () => {
    const rows = [session('a', { status: 'succeeded', awaitingAnswer: true })];
    expect(
      reconcileAttachedSessionStatus(rows, {
        paneId: 'a',
        attachedId: 'a',
        status: 'succeeded',
      }),
    ).toBe(rows);
    const resumed = reconcileAttachedSessionStatus(rows, {
      paneId: 'a',
      attachedId: 'a',
      status: 'running',
      awaitingAnswer: true,
    });
    expect(resumed[0]?.status).toBe('running');
    expect(resumed[0]).not.toHaveProperty('awaitingAnswer');
    // A detached or other-pane fold lends nothing.
    expect(
      reconcileAttachedSessionStatus(rows, {
        paneId: 'a',
        attachedId: 'b',
        status: 'succeeded',
        awaitingAnswer: false,
      }),
    ).toBe(rows);
  });

  it('orders the row mark: running, then awaiting, then failed, then the time', () => {
    expect(sessionRowMark({ status: 'running', awaitingAnswer: true })).toBe('running');
    expect(sessionRowMark({ status: 'queued' })).toBe('queued');
    expect(sessionRowMark({ status: 'failed', awaitingAnswer: true })).toBe('awaiting');
    expect(sessionRowMark({ status: 'cancelled', awaitingAnswer: true })).toBe('awaiting');
    expect(sessionRowMark({ status: 'failed' })).toBe('failed');
    expect(sessionRowMark({ status: 'succeeded' })).toBeNull();
    expect(sessionRowMark({ status: 'cancelled' })).toBeNull();
  });
});
