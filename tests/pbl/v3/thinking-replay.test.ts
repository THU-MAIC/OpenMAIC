// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { ThinkingBlock } from '@/components/workbench/chat/thinking-block';
import { projectConversation } from '@/lib/server/pbl-v3/conversation';
import { createThinkingTimingTracker } from '@/lib/server/pbl-v3/thinking-timing';
import type { PersistedAgentSessionEvent } from '@openmaic/storage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('hides a blank PBL card but retains either its public topic or its expandable text', () => {
  const card = (text: string, headline: string | null) =>
    renderToStaticMarkup(createElement(ThinkingBlock, { text, headline }));
  expect(card(' \n ', null)).toBe('');
  expect(card(' \n ', 'Return values')).toContain('Return values');
  expect(card('', 'Return values')).toContain('disabled');
  for (const text of ['OK', '#', 'Next', 'A short note.'])
    expect(card(text, null)).toContain('aria-expanded="false"');
});

it('preserves each card boundary in compacted snapshots and legacy end events', () => {
  const frame = (
    id: number,
    type: string,
    content: unknown[] = [],
  ): PersistedAgentSessionEvent => ({
    id,
    ts: id,
    attempt: 1,
    type,
    data: { pblMessageId: 1, message: { role: 'assistant', content } },
  });
  const first = {
    type: 'thinking',
    thinking: 'Sample',
    headlineEndedAt: 10,
    headline: { text: 'Empty lists', locale: 'en-US' },
  };
  const second = { type: 'thinking', thinking: 'Sample', headlineEndedAt: null };
  const contents = [first, { type: 'text', text: 'Answer' }, second];
  const events = [
    frame(1, 'message_start'),
    frame(20, 'message_update', contents),
    frame(21, 'thinking_end'),
  ];
  const parts = (events: PersistedAgentSessionEvent[]) =>
    projectConversation(events, 'coder', true)[0]!.parts;
  expect(parts(events)).toMatchObject([
    { streaming: false, endedAt: 10, headline: first.headline },
    { kind: 'text' },
    { streaming: true },
  ]);
  const title = { text: 'Stable order', locale: 'en-US' };
  const last = frame(30, 'message_end', [
    first,
    contents[1],
    { ...second, headlineEndedAt: 29, headline: title },
  ]);
  expect(parts([events[0]!, last])).toMatchObject([
    { headline: first.headline, endedAt: 10 },
    { kind: 'text' },
    { headline: title, endedAt: 29, streaming: false },
  ]);
});

it('keeps an expanded thinking block open as compacted live snapshots replace one another', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const track = createThinkingTimingTracker();
  const snapshot = (text: string) => ({
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: text }] },
  });
  const event = (id: number, type: string, data: unknown): PersistedAgentSessionEvent => ({
    id,
    ts: id,
    type,
    attempt: 1,
    data: track(type, data, id),
  });
  const start = event(1, 'message_start', snapshot(''));
  const render = async (update: PersistedAgentSessionEvent, running = true) => {
    const part = projectConversation([start, update], 'coder', running)[0]!.parts[0]!;
    if (part.kind !== 'thinking') throw new Error('Expected thinking');
    await act(async () =>
      root.render(
        createElement(ThinkingBlock, {
          key: part.id,
          text: part.text,
          streaming: part.streaming,
          startedAt: part.startedAt,
          endedAt: part.endedAt,
        }),
      ),
    );
  };
  try {
    await render(event(5, 'message_update', snapshot('First thought')));
    await act(async () => container.querySelector('button')!.click());
    expect(container.querySelector('[data-open="true"]')).not.toBeNull();
    await render(event(20, 'message_update', snapshot('More reasoning')));
    expect(container.querySelector('[data-open="true"]')).not.toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe('More reasoning');
    await render(event(30, 'message_end', snapshot('Complete reasoning')), false);
    expect(container.querySelector('[data-open="true"]')).not.toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe('Complete reasoning');
  } finally {
    await act(async () => root.unmount());
  }
});
