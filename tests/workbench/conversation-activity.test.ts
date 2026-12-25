import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isConversationAtWork, whileSending } from '@/lib/workbench/conversation-activity';
import { useWorkbenchStore } from '@/lib/workbench/session-store';

const initial = useWorkbenchStore.getState();
const set = (state: Partial<typeof initial>) => useWorkbenchStore.setState(state);

describe('isConversationAtWork', () => {
  beforeEach(() => set({ ...initial, sessionId: 's', replaying: false, status: 'succeeded' }));
  afterEach(() => useWorkbenchStore.setState(initial, true));

  it('is false for one at rest, and for one that is not open', () => {
    expect(isConversationAtWork('s')).toBe(false);
    set({ status: 'running' });
    expect(isConversationAtWork('other')).toBe(false);
  });

  it.each([
    { status: 'connecting' },
    { status: 'queued' },
    { status: 'running' },
    { replaying: true },
    { generationOpen: true },
    { waitingKey: 'k' },
    { waitingArmed: true },
  ] as Array<Partial<typeof initial>>)('is true with %o', (state) => {
    set(state);
    expect(isConversationAtWork('s')).toBe(true);
  });

  it('is true from sending a message until its event has come in', async () => {
    let answer!: (receipt: { seq: number }) => void;
    const sent = whileSending('s', new Promise<{ seq: number }>((resolve) => (answer = resolve)));
    set({ lastEventId: 4 });
    expect(isConversationAtWork('s')).toBe(true);
    answer({ seq: 5 });
    await sent;
    expect(isConversationAtWork('s')).toBe(true);
    set({ lastEventId: 5 });
    expect(isConversationAtWork('s')).toBe(false);
  });

  it('is false again after a message that could not be sent', async () => {
    await expect(whileSending('s', Promise.reject(new Error('offline')))).rejects.toThrow();
    set({ lastEventId: 5 });
    expect(isConversationAtWork('s')).toBe(false);
  });
});
