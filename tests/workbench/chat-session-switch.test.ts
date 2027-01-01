// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ChatNode } from '@/lib/workbench/session-store';
import { ChatTimeline } from '@/components/workbench/chat/chat-timeline';

vi.mock('@/lib/workbench/use-skill-chip-names', () => ({
  useSkillChipNames: () => new Map(),
}));

it('shows the correct reply when returning to a session with matching event IDs', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = (sessionId: string, answer: string, finished = true) => {
    const chat: ChatNode[] = [{ key: 'e1-u', kind: 'user', text: `Reply only ${answer}` }];
    if (finished) chat.push({ key: 'e4', kind: 'assistant', messageId: 'e5', text: answer });
    return act(async () => root.render(createElement(ChatTimeline, { sessionId, chat, plan: [] })));
  };
  const reply = () => host.querySelector('.wb-prose')?.textContent;

  try {
    await show('A', '1');
    expect(reply()).toBe('1');
    // The new conversation starts with just its opening prompt.
    await show('B', '2', false);
    await show('B', '2');
    expect(reply()).toBe('2');
    await show('A', '1');
    expect(host.textContent).toContain('Reply only 1');
    expect(reply()).toBe('1');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
