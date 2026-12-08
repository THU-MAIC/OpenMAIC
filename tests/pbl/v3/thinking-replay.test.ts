// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { ThinkingActivity } from '@/components/scene-renderers/pbl/v3/tool-activity';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import { projectConversation } from '@/lib/server/pbl-v3/conversation';
import { createThinkingTimingTracker } from '@/lib/server/pbl-v3/thinking-timing';
import type { PersistedAgentSessionEvent } from '@openmaic/storage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('keeps an expanded thinking block open as compacted live snapshots replace one another', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const locale = 'zh-CN';
  const i18n = createInstance();
  await i18n.init({
    lng: locale,
    resources: { [locale]: { translation: await loadLocaleResource(locale) } },
  });
  const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);
  const started = t('pblV3.thoughtActivity.started', { time: '' }).trim();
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
        createElement(ThinkingActivity, {
          key: part.id,
          part,
          locale,
          t,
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
    expect(container.querySelector('pre')?.textContent).toContain(started);
    expect(container.querySelector('[data-streaming="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain('More reasoning');
    await render(event(30, 'message_end', snapshot('Complete reasoning')), false);
    expect(container.querySelector('[data-open="true"]')).not.toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain(started);
    expect(container.querySelector('[data-streaming="true"]')).toBeNull();
    expect(container.textContent).not.toContain('Complete reasoning');
  } finally {
    await act(async () => root.unmount());
  }
});
