// @vitest-environment jsdom
import { act, createElement, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useNarration } from '@/components/scene-renderers/pbl/v3/use-narration';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import * as speech from '@/lib/pbl/v3/narration-speech';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const settings = vi.hoisted(() => ({ ttsMuted: false, ttsVolume: 1, playbackSpeed: 1 }));
vi.mock('@/lib/store/settings', () => ({
  useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
}));
const audio = vi.hoisted(() => ({
  cleanup: vi.fn(),
  handleSegmentSealed: vi.fn(),
  shouldHold: vi.fn(() => ({ holding: false, segmentDone: 0 })),
  pause: vi.fn(),
  resume: vi.fn(),
  failedNarration: null as null | {
    messageId: string;
    partId: string;
    agentId: string;
    chunkIndex: number;
    chunkCount: number;
  },
}));
vi.mock('@/lib/hooks/use-discussion-tts', () => ({ useDiscussionTTS: () => audio }));
vi.mock('@/lib/model-settings/use-model-settings', () => ({ useModelCapabilities: () => ({}) }));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ locale: 'en-US', t: (key: string) => key }),
}));

afterEach(() => {
  audio.failedNarration = null;
  audio.shouldHold.mockReturnValue({ holding: false, segmentDone: 0 });
  vi.clearAllMocks();
});

function draw(id: string, seq: number): LearningConversationEntry['parts'][number] {
  return {
    kind: 'tool',
    id,
    name: 'wb_draw_text',
    action: 'board',
    status: 'succeeded',
    display: { op: 'text', seq },
  };
}

function words(id: string): LearningConversationEntry['parts'][number] {
  return { kind: 'text', id, text: id + '.' };
}

const previewPoint: LearningConversationEntry['parts'][number] = {
  id: 'point',
  name: 'point_at_preview',
  kind: 'tool',
  action: 'board',
  status: 'succeeded',
  display: { op: 'point', target: { pointer: 'spotlight', label: 'Preview action' } },
};

function observeBoard(
  options: Parameters<typeof useNarration>[2] = {
    versionedBoard: true,
    journey: 'four-stage',
  },
) {
  const root = createRoot(document.createElement('div'));
  let narration!: ReturnType<typeof useNarration>;
  const onBoard = vi.fn();
  const onPoint = vi.fn();
  type LessonProps = { replies: LearningConversationEntry[]; stage: string; reachable?: boolean };
  function Lesson({ replies, stage, reachable }: LessonProps) {
    const api = useNarration(replies, stage, {
      ...options,
      onBoard,
      onPoint,
      canPointAt: reachable === undefined ? undefined : () => reachable,
    });
    useLayoutEffect(() => {
      narration = api;
    });
    return null;
  }
  return {
    show: (replies: LearningConversationEntry[], stage = 'stage', reachable?: boolean) =>
      act(() => root.render(createElement(Lesson, { replies, stage, reachable }))),
    narration: () => narration,
    onBoard,
    onPoint,
    unmount: () => act(() => root.unmount()),
  };
}

it('restores the settled board once when a new question interrupts speech in a seven-step lesson', async () => {
  vi.useFakeTimers();
  const board = observeBoard({});
  audio.shouldHold.mockReturnValue({ holding: true, segmentDone: 0 });
  const live: LearningConversationEntry = {
    id: 'opening',
    inputId: 1,
    speaker: 'discussion',
    status: 'running',
    parts: [words('Read the table'), draw('table', 0)],
  };
  const finished = { ...live, status: 'succeeded' } as const;
  const question: LearningConversationEntry = { id: 'question', speaker: 'user', parts: [] };
  try {
    await board.show([live]);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(audio.handleSegmentSealed).toHaveBeenCalledTimes(1);
    await board.show([finished]);
    expect(board.onBoard).not.toHaveBeenCalled();
    await board.show([finished, question]);
    expect(board.onBoard.mock.calls).toEqual([[true]]);
    await board.show([finished, { ...question }]);
    expect(board.onBoard.mock.calls).toEqual([[true]]);
    expect(audio.handleSegmentSealed).toHaveBeenCalledTimes(1);
  } finally {
    await board.unmount();
    vi.useRealTimers();
  }
});

it('uses the visible file label to pace a silent seven-step explanation before its board', async () => {
  vi.useFakeTimers();
  const board = observeBoard({ files: ['examples/grid.ts'] });
  const spoken = 'See lines four through eight of grid dot T S in the examples directory.';
  const projection = vi.spyOn(speech, 'synthesisText').mockReturnValue(spoken);
  try {
    await board.show([
      {
        id: 'reply',
        inputId: 1,
        speaker: 'planner',
        status: 'running',
        parts: [
          {
            kind: 'text',
            id: 'location',
            text: 'See [lines 4–8](#pbl-file=examples%2Fgrid.ts&line=4&end=8).',
          },
          draw('diagram', 0),
        ],
      },
    ]);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(audio.handleSegmentSealed).toHaveBeenCalledWith('reply', 'location', spoken, 'planner');
    expect(board.onBoard).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(board.onBoard.mock.calls).toEqual([[true]]);
  } finally {
    projection.mockRestore();
    await board.unmount();
    vi.useRealTimers();
  }
});

it.each([true, false])(
  'resolves a historical pointer once when the preview is initially reachable=%s',
  async (reachable) => {
    const board = observeBoard();
    const settled: LearningConversationEntry = {
      id: 'reply',
      inputId: 1,
      speaker: 'planner',
      status: 'succeeded',
      parts: [draw('diagram', 0), previewPoint],
    };
    try {
      await board.show([settled], 'stage', reachable);
      expect(board.onBoard.mock.calls).toEqual([[!reachable]]);
      await board.show([{ ...settled }], 'stage', !reachable);
      expect(board.onBoard.mock.calls).toEqual([[!reachable]]);
      await board.show(
        [{ ...settled, parts: [...settled.parts, draw('next diagram', 1)] }],
        'stage',
        !reachable,
      );
      expect(board.onBoard.mock.calls).toEqual([[!reachable], [true]]);
    } finally {
      await board.unmount();
    }
  },
);

it('lets an active pointer land when its target first becomes reachable', async () => {
  const board = observeBoard();
  vi.useFakeTimers();
  const live: LearningConversationEntry = {
    id: 'reply',
    speaker: 'planner',
    inputId: 1,
    status: 'running',
    parts: [draw('diagram', 0), previewPoint, words('try the preview')],
  };
  try {
    await board.show([live], 'stage', false);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(board.onBoard.mock.calls).toEqual([[true]]);
    await board.show([live], 'stage', true);
    expect(board.onBoard.mock.calls).toEqual([[true], [false]]);
    await board.show([live], 'stage', false);
    expect(board.onBoard.mock.calls).toEqual([[true], [false]]);
  } finally {
    await board.unmount();
    vi.useRealTimers();
    audio.handleSegmentSealed.mockClear();
  }
});

it.each(['cancelled', 'failed'] as const)(
  'keeps the presented version through a %s reply and a late retry receipt',
  async (status) => {
    vi.useFakeTimers();
    const board = observeBoard();
    const earlier: LearningConversationEntry = {
      id: 'earlier',
      inputId: 1,
      speaker: 'planner',
      status: 'succeeded',
      parts: [draw('base', 0)],
    };
    const live: LearningConversationEntry = {
      id: 'reply',
      inputId: 2,
      speaker: 'planner',
      status: 'running',
      parts: [draw('first', 1), words('first passage'), draw('second', 2), words('second passage')],
    };
    const completed: LearningConversationEntry = {
      ...live,
      status: 'succeeded',
      retryCommandId: 'resume',
      continuationStart: live.parts.length,
      parts: [...live.parts, draw('continued', 3), words('continued passage')],
    };
    try {
      await board.show([earlier, live]);
      await act(() => vi.advanceTimersByTimeAsync(600));
      expect(board.narration().boardCursor?.seq).toBe(1);
      await board.show([earlier, { ...live, status }]);
      let acknowledge!: (accepted: boolean) => void;
      await act(() => {
        acknowledge = board.narration().beginRetry('resume');
      });
      await board.show([earlier, completed]);
      expect(board.narration().boardCursor?.seq).toBe(1);
      await act(() => acknowledge(true));
      expect(board.narration().boardCursor?.seq).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(board.narration().boardCursor?.seq).toBe(3);
      await act(() => acknowledge(true));
      expect(board.narration().boardCursor?.seq).toBe(3);

      const next: LearningConversationEntry = {
        id: 'next',
        inputId: 3,
        speaker: 'planner',
        status: 'running',
        parts: [words('new question')],
      };
      await board.show([earlier, completed, next]);
      // The next input may use the saved board of completed turns.
      expect(board.narration().boardCursor?.seq).toBe(3);
      await board.show(
        [{ ...live, parts: [draw('new stage', 0), words('new stage passage')] }],
        'next-stage',
      );
      await act(() => acknowledge(true));
      expect(board.narration().boardCursor).toBeDefined();
      expect(board.narration().boardCursor?.seq).toBeUndefined();
    } finally {
      await board.unmount();
      vi.useRealTimers();
      audio.handleSegmentSealed.mockClear();
    }
    const reopened = observeBoard();
    try {
      await reopened.show([earlier, completed]);
      expect(reopened.narration().boardCursor).toBeUndefined();
      expect(audio.handleSegmentSealed).not.toHaveBeenCalled();
    } finally {
      await reopened.unmount();
    }
  },
);

it('presents saved board cues during local reading of a failed reply', async () => {
  vi.useFakeTimers();
  const board = observeBoard();
  const first: LearningConversationEntry = {
    id: 'reply',
    speaker: 'planner',
    inputId: 1,
    status: 'running',
    parts: [draw('input', 0), words('Read the input before comparing the output')],
  };
  const failed: LearningConversationEntry = {
    ...first,
    status: 'failed',
    parts: [...first.parts, draw('output', 1), words('Compare the output'), previewPoint],
  };
  try {
    await board.show([first]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(board.onBoard.mock.calls).toEqual([[true]]);
    await act(() => board.narration().togglePause());
    await board.show([failed]);
    await act(() => vi.advanceTimersByTimeAsync(8000));
    expect(board.narration().paused).toBe(true);
    expect(board.narration().boardCursor?.seq).toBe(0);
    expect(board.onBoard.mock.calls).toEqual([[true]]);
    // The learner can minimize at this point. Only the next presented drawing reopens it.
    await act(() => board.narration().togglePause());
    // Allow each queued action its own React commit, as in a visible workspace.
    for (let i = 0; i < 80 && board.onBoard.mock.calls.length < 3; i++) {
      await act(() => vi.advanceTimersByTimeAsync(100));
    }
    expect(board.narration().boardCursor?.seq).toBe(1);
    expect(board.onBoard.mock.calls).toEqual([[true], [true], [false]]);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(board.onBoard).toHaveBeenCalledTimes(3);
  } finally {
    await board.unmount();
    vi.useRealTimers();
  }
  const history = observeBoard();
  try {
    await history.show([failed]);
    expect(history.onBoard).not.toHaveBeenCalled();
  } finally {
    await history.unmount();
  }
});

it.each(['available', 'slow', 'failed', 'muted'] as const)(
  'releases board writes in reading order with %s audio',
  async (voice) => {
    vi.useFakeTimers();
    const board = observeBoard();
    audio.shouldHold.mockReturnValue({
      holding: voice === 'slow' || voice === 'failed',
      segmentDone: 0,
    });
    if (voice === 'failed')
      audio.failedNarration = {
        messageId: 'reply',
        partId: 'first idea',
        agentId: 'planner',
        chunkIndex: 0,
        chunkCount: 1,
      };
    const turn: LearningConversationEntry = {
      id: 'reply',
      inputId: 1,
      speaker: 'planner',
      status: 'running',
      parts: [words('first idea'), draw('diagram', 0), words('next idea'), draw('comparison', 1)],
    };
    try {
      settings.ttsMuted = voice === 'muted';
      await board.show([turn]);
      await act(() => vi.advanceTimersByTimeAsync(40));
      expect(board.narration().boardCursor?.seq).toBeUndefined();
      expect(board.onBoard).not.toHaveBeenCalled();
      await act(() => board.narration().togglePause());
      await board.show([{ ...turn, status: 'succeeded' }]);
      await act(() => vi.advanceTimersByTimeAsync(10000));
      expect(board.narration().boardCursor?.seq).toBeUndefined();
      expect(board.onBoard).not.toHaveBeenCalled();
      await act(() => board.narration().togglePause());
      for (const seq of [0, 1]) {
        for (
          let elapsed = 0;
          elapsed < 8000 && board.narration().boardCursor?.seq !== seq;
          elapsed += 100
        )
          await act(() => vi.advanceTimersByTimeAsync(100));
        expect(board.narration().boardCursor?.seq).toBe(seq);
      }
      expect(board.onBoard.mock.calls).toEqual([[true], [true]]);
    } finally {
      await board.unmount();
      settings.ttsMuted = false;
      vi.useRealTimers();
    }
  },
);

it('shows a trailing drawing even when the model has supplied no following words', async () => {
  vi.useFakeTimers();
  const board = observeBoard();
  const live: LearningConversationEntry = {
    id: 'reply',
    speaker: 'planner',
    inputId: 1,
    status: 'running',
    parts: [draw('diagram', 0)],
  };
  try {
    await board.show([live]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(board.narration().boardCursor?.seq).toBe(0);
    expect(board.onBoard.mock.calls).toEqual([[true]]);
    expect(audio.handleSegmentSealed).not.toHaveBeenCalled();
  } finally {
    await board.unmount();
    vi.useRealTimers();
  }
});

it('discards unread board cues when a new question replaces a paused reply, including across a text-only answer', async () => {
  vi.useFakeTimers();
  const board = observeBoard();
  const old: LearningConversationEntry = {
    id: 'old',
    speaker: 'planner',
    inputId: 1,
    status: 'running',
    parts: [draw('on screen', 0), words('first idea')],
  };
  const completed: LearningConversationEntry = {
    ...old,
    status: 'succeeded',
    parts: [...old.parts, draw('not shown', 1)],
  };
  const question: LearningConversationEntry = {
    id: 'question',
    speaker: 'user',
    inputId: 2,
    parts: [words('a different question')],
  };
  const answer: LearningConversationEntry = {
    id: 'new',
    speaker: 'planner',
    inputId: 2,
    status: 'running',
    parts: [words('answer')],
  };
  try {
    await board.show([old]);
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(board.narration().boardCursor?.seq).toBe(0);
    await act(() => board.narration().togglePause());
    await board.show([completed]);
    await board.show([completed, question]);
    expect(board.narration().boardCursor?.seq).toBe(0);
    await board.show([completed, question, answer]);
    await act(() => vi.advanceTimersByTimeAsync(450));
    expect(board.narration().boardCursor?.seq).toBe(0);
    await board.show([completed, question, { ...answer, status: 'succeeded' }]);
    await act(() => vi.advanceTimersByTimeAsync(12000));
    expect(board.narration().boardCursor?.seq).toBe(0);
    expect(board.onBoard.mock.calls).toEqual([[true]]);
    const fresh = observeBoard();
    try {
      await fresh.show([completed, question]);
      expect(fresh.narration().boardCursor).toBeUndefined();
      expect(fresh.onBoard.mock.calls).toEqual([[true]]);
    } finally {
      await fresh.unmount();
    }
  } finally {
    await board.unmount();
    vi.useRealTimers();
  }
});

it.each(['draw', 'point'] as const)(
  'freezes a running %s at the reading head when its success arrives during pause',
  async (kind) => {
    vi.useFakeTimers();
    const board = observeBoard();
    const success = kind === 'draw' ? draw('pending', 1) : { ...previewPoint, id: 'pending' };
    const pending = { ...success, status: 'running' } as typeof success;
    const live: LearningConversationEntry = {
      id: 'answer',
      inputId: 1,
      speaker: 'planner',
      status: 'running',
      parts: [draw('base', 0), pending, words('after the tool')],
    };
    try {
      await board.show([live]);
      await act(() => vi.advanceTimersByTimeAsync(1500));
      expect(board.narration().tools.at(-1)).toMatchObject({ id: 'pending', status: 'running' });
      expect(board.narration().boardCursor?.seq).toBe(0);
      expect(board.onBoard.mock.calls).toEqual([[true]]);
      board.onPoint.mockClear();
      await act(() => board.narration().togglePause());
      await board.show([
        { ...live, status: 'succeeded', parts: [live.parts[0], success, live.parts[2]] },
      ]);
      await act(() => vi.advanceTimersByTimeAsync(1200));
      expect(board.narration().paused).toBe(true);
      expect(board.narration().boardCursor?.seq).toBe(0);
      expect(board.onBoard.mock.calls).toEqual([[true]]);
      expect(board.onPoint).not.toHaveBeenCalled();
      await act(() => board.narration().togglePause());
      expect(board.narration().boardCursor?.seq).toBe(kind === 'draw' ? 1 : 0);
      expect(board.onBoard.mock.calls).toEqual([[true], [kind === 'draw']]);
      if (kind === 'point')
        expect(board.onPoint).toHaveBeenCalledWith(
          { pointer: 'spotlight', label: 'Preview action' },
          'answer/pending',
        );
    } finally {
      await board.unmount();
      vi.useRealTimers();
    }
  },
);
