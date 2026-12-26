/**
 * Following a conversation's event log over the Runtime contract: what reaches
 * the page, and how the stream goes on after it was dropped or refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { followSessionEvents } from '@/lib/workbench/session-events';

class FakeSource extends EventTarget {
  readyState = 1;
  refusalCode: string | null = null;
  closed = false;
  constructor(readonly url: string) {
    super();
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  send(frame: { type: string } & Record<string, unknown>) {
    this.dispatchEvent(new MessageEvent(frame.type, { data: JSON.stringify(frame) }));
  }
  event(seq: number, phase = 'live', type = 'message_update') {
    this.send({ type, seq, ts: seq * 10, attempt: 1, data: { n: seq }, phase });
  }
  caughtUp(seq: number) {
    this.send({ type: 'caught_up', from: 0, seq });
  }
  /** The connection dropped; the source opens it again by itself. */
  drop() {
    this.readyState = 0;
    this.dispatchEvent(new Event('error'));
  }
  refuse(code: string | null) {
    this.refusalCode = code;
    this.readyState = 2;
    this.dispatchEvent(new Event('error'));
  }
}

describe('followSessionEvents', () => {
  let sources: FakeSource[];
  let heard: string[];
  let stop: () => void;

  const follow = (after = 0) => {
    stop = followSessionEvents(
      's 1',
      after,
      ['message_update', 'user_message'],
      {
        onEvent: ({ id, type, ts, attempt, data }, phase) => {
          heard.push(`${phase} ${type} ${id}`);
          expect({ ts, attempt, data }).toEqual({ ts: id * 10, attempt: 1, data: { n: id } });
        },
        onCaughtUp: () => heard.push('caught up'),
        onOpen: () => heard.push('open'),
        onDropped: () => heard.push('dropped'),
        onRefused: (code, final) => heard.push(`${final ? 'over' : 'refused'} ${code}`),
      },
      {
        open: (url) => {
          const source = new FakeSource(url);
          sources.push(source);
          return source as never;
        },
        random: () => 1,
      },
    );
  };

  beforeEach(() => {
    vi.useFakeTimers();
    sources = [];
    heard = [];
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('tells the backlog, that it is over, and what comes live', () => {
    follow(4);
    expect(sources[0].url).toBe('/api/v1/sessions/s%201/events?afterSeq=4');
    sources[0].dispatchEvent(new Event('open'));
    sources[0].event(5, 'backlog', 'user_message');
    sources[0].caughtUp(5);
    sources[0].event(6);
    expect(heard).toEqual(['open', 'backlog user_message 5', 'caught up', 'live message_update 6']);
  });

  it('tells nothing twice, and leaves out a malformed frame', () => {
    follow(4);
    sources[0].event(4, 'backlog');
    sources[0].event(5);
    sources[0].event(5);
    sources[0].dispatchEvent(new MessageEvent('message_update', { data: '{' }));
    sources[0].dispatchEvent(new MessageEvent('message_update', { data: 'null' }));
    sources[0].dispatchEvent(new MessageEvent('caught_up', { data: '{' }));
    expect(heard).toEqual(['live message_update 5']);
  });

  it('leaves a dropped connection to the source', () => {
    follow();
    sources[0].drop();
    vi.advanceTimersByTime(60_000);
    expect(sources).toHaveLength(1);
    sources[0].event(1, 'backlog');
    sources[0].caughtUp(1);
    expect(heard).toEqual(['dropped', 'backlog message_update 1', 'caught up']);
  });

  it.each(['TOO_MANY_STREAMS', 'RUNTIME_UNAVAILABLE', null])(
    'opens a new stream after a refusal that may pass (%s), from the last event',
    (code) => {
      follow();
      // The newest event is of a type nobody asked for.
      sources[0].event(7, 'backlog');
      sources[0].caughtUp(9);
      sources[0].refuse(code);
      vi.advanceTimersByTime(999);
      expect(sources).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sources[1].url).toBe('/api/v1/sessions/s%201/events?afterSeq=9');

      // Longer each time, at most 30 s, and from the start once it caught up.
      for (const wait of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
        const { length } = sources;
        sources[length - 1].refuse(code);
        vi.advanceTimersByTime(wait - 1);
        expect(sources).toHaveLength(length);
        vi.advanceTimersByTime(1);
        expect(sources).toHaveLength(length + 1);
      }
      sources.at(-1)!.caughtUp(9);
      const { length } = sources;
      sources.at(-1)!.refuse(code);
      vi.advanceTimersByTime(1_000);
      expect(sources).toHaveLength(length + 1);
    },
  );

  it.each([
    'NOT_FOUND',
    'OWNER_RETIRED',
    'NOT_IMPLEMENTED',
    'INVALID_CREDENTIAL',
    'UNAUTHENTICATED',
  ])('ends for good on %s', (code) => {
    follow();
    sources[0].refuse(code);
    vi.advanceTimersByTime(60_000);
    expect(sources).toHaveLength(1);
    expect(heard).toEqual([`over ${code}`]);
  });

  it('is silent once it was stopped, also while it waits to try again', () => {
    follow();
    stop();
    expect(sources[0].closed).toBe(true);
    sources[0].event(1);
    sources[0].caughtUp(1);
    sources[0].refuse(null);
    follow();
    sources[1].refuse(null);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(sources).toHaveLength(2);
    expect(heard).toEqual(['refused null']);
  });
});
