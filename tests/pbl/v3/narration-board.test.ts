// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useNarration } from '@/components/scene-renderers/pbl/v3/use-narration';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const audio = vi.hoisted(() => ({
  cleanup: vi.fn(),
  handleSegmentSealed: vi.fn(),
  shouldHold: () => ({ holding: true, segmentDone: 0 }),
}));
vi.mock('@/lib/hooks/use-discussion-tts', () => ({ useDiscussionTTS: () => audio }));
vi.mock('@/lib/model-settings/use-model-settings', () => ({ useModelCapabilities: () => ({}) }));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it('recovers the completed drawing when a new question supersedes its narration, without replaying speech', async () => {
  const root = createRoot(document.createElement('div'));
  const onBoard = vi.fn();
  const opening: LearningConversationEntry = {
    id: 'opening',
    inputId: 1,
    speaker: 'discussion',
    status: 'running',
    parts: [
      {
        id: 'speech',
        kind: 'text',
        text: 'See `format_greeting`.\n\n| Name | Greeting |\n| --- | --- |\n| Lin | Good morning, good afternoon |',
      },
      { id: 'list', kind: 'tool', action: 'board', status: 'succeeded', display: { op: 'table' } },
    ],
  };
  const finished: LearningConversationEntry = { ...opening, status: 'succeeded' };
  const question: LearningConversationEntry = { id: 'q', speaker: 'user', parts: [] };
  function Lesson({ turns }: { turns: LearningConversationEntry[] }) {
    useNarration(turns, 'stage-one', { onBoard });
    return null;
  }
  const show = (turns: LearningConversationEntry[]) =>
    act(async () => root.render(createElement(Lesson, { turns })));
  vi.useFakeTimers();
  try {
    await show([opening]);
    await act(async () => vi.advanceTimersByTime(2500));
    expect(audio.handleSegmentSealed).toHaveBeenCalledTimes(1);
    expect(audio.handleSegmentSealed).toHaveBeenCalledWith(
      'opening',
      'speech',
      'See format_greeting.\n\nName, Greeting\nLin, Good morning, good afternoon',
      'discussion',
    );
    await show([finished]);
    expect(onBoard).not.toHaveBeenCalled(); // The original voice still owns the playhead.
    await show([finished, question]);
    expect(onBoard.mock.calls).toEqual([[true]]);
    await show([finished, { ...question }]);
    expect(onBoard.mock.calls).toEqual([[true]]); // A manual minimize would stay put.
    expect(audio.handleSegmentSealed).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it('paces a silent explanation by the visible file label before revealing the next board', async () => {
  const root = createRoot(document.createElement('div'));
  const onBoard = vi.fn();
  const hold = vi.spyOn(audio, 'shouldHold').mockReturnValue({ holding: false, segmentDone: 0 });
  const turn: LearningConversationEntry = {
    id: 'reply',
    inputId: 1,
    speaker: 'planner',
    status: 'running',
    parts: [
      {
        kind: 'text',
        id: 'location',
        text: '看 [a/b/c.ts:4–8](#pbl-file=a%2Fb%2Fc.ts&line=4&end=8)。',
      },
      { kind: 'tool', id: 'board', action: 'board', status: 'succeeded', display: { op: 'table' } },
    ],
  };
  function Lesson() {
    useNarration([turn], 'plan', { files: ['a/b/c.ts'], onBoard });
    return null;
  }
  vi.useFakeTimers();
  try {
    await act(async () => root.render(createElement(Lesson)));
    await act(async () => vi.advanceTimersByTime(2000));
    expect(onBoard).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(onBoard.mock.calls).toEqual([[true]]);
  } finally {
    await act(async () => root.unmount());
    hold.mockRestore();
    vi.useRealTimers();
  }
});
