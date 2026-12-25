// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { afterEach, expect, it, vi } from 'vitest';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import type { LearningView } from '@/lib/pbl/v3/types';
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/scene-renderers/pbl/v3/conversation-scroll', () => ({
  ConversationViewport: ({ children }: { children: ReactNode }) => children,
}));
const mocks = vi.hoisted(() => ({ container: null as HTMLElement | null }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children: unknown;
  }) =>
    open
      ? createElement(
          'div',
          null,
          createElement('button', { onClick: () => onOpenChange(false) }, 'close'),
          children as never,
        )
      : null,
  DialogContent: ({
    children,
    container,
  }: {
    children: unknown;
    container: HTMLElement | null;
  }) => {
    mocks.container = container;
    return createElement('div', null, children as never);
  },
  DialogTitle: ({ children }: { children: unknown }) =>
    createElement('h2', null, children as never),
  DialogDescription: ({ children }: { children: unknown }) =>
    createElement('p', null, children as never),
}));
import { ConversationHistory } from '@/components/scene-renderers/pbl/v3/conversation-history';
import { LearningConversation } from '@/components/scene-renderers/pbl/v3/conversation';
import { BubbleTools, ToolActivity } from '@/components/scene-renderers/pbl/v3/tool-activity';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['zh-CN', '参数', '互动白板 · 表格', '检查作品运行状态', '设置回复语言', '向你提问', '指向作品'],
  [
    'en-US',
    'Input',
    'Interactive Whiteboard · Table',
    'Check app status',
    'Set reply language',
    'Ask you a question',
    'Point at the app',
  ],
  [
    'de-DE',
    'Eingabe',
    'Interaktives Whiteboard · Tabelle',
    'App-Status prüfen',
    'Antwortsprache festlegen',
    'Dir eine Frage stellen',
    'Auf die App zeigen',
  ],
])(
  'uses %s labels in tool rows while preserving source diagnostics',
  async (locale, inputLabel, ...labels) => {
    const i18n = createInstance();
    await i18n.init({
      lng: locale,
      resources: { [locale]: { translation: await loadLocaleResource(locale) } },
    });
    const t = (key: string) => i18n.t(key);
    type ToolPart = Extract<LearningConversationEntry['parts'][number], { kind: 'tool' }>;
    const calls: Pick<ToolPart, 'name' | 'action' | 'args' | 'display' | 'result'>[] = [
      { name: 'wb_draw_table', action: 'board', display: { op: 'table' } },
      {
        name: 'inspect_application',
        action: 'tool',
        args: {},
        result: 'Connection refused (ECONNREFUSED)',
      },
      { name: 'set_response_language', action: 'tool' },
      { name: 'request_learner_help', action: 'tool' },
      { name: 'point_at_preview', action: 'board', display: { op: 'point' } },
    ];
    const tools = calls.map<ToolPart>((tool, index) => ({
      ...tool,
      id: String(index),
      kind: 'tool',
      status: tool.result ? 'failed' : 'succeeded',
    }));
    const compact = renderToStaticMarkup(createElement(BubbleTools, { tools, t }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          tools.map((tool) => createElement(ToolActivity, { key: tool.id, tools: [tool], t })),
        ),
      );
      const heads = Array.from(container.querySelectorAll('button'));
      expect(heads.map((head) => head.textContent)).toEqual(labels);
      for (const label of labels) expect(compact).toContain(label);
      await act(async () => heads[1]!.click());
      expect(container.textContent).toContain(inputLabel);
      expect(container.textContent).toContain('Connection refused (ECONNREFUSED)');
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('names an opening lookup and keeps its original quote and source in the expanded card', async () => {
  const excerpt = {
    sessionId: 'opening-session',
    sequence: 17,
    speaker: 'learner',
    text: 'I sort by color.',
  };
  const view = {
    id: 'study',
    state: { journey: 'four-stage', position: { milestoneIndex: 0, stageIndex: 3 } },
    actions: [],
    conversation: [
      {
        id: 'recap',
        speaker: 'mentor',
        parts: [
          {
            kind: 'tool',
            id: 'lookup',
            name: 'read_opening_discussion',
            action: 'tool',
            status: 'succeeded',
            args: { speaker: 'learner', query: 'color' },
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    milestoneId: 'first',
                    excerpts: [excerpt],
                    nextAfter: null,
                  }),
                },
              ],
            },
          },
        ],
      },
    ],
  } as unknown as LearningView;
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(createElement(LearningConversation, { view, actionsDisabled: false, sent: 0 })),
    );
    const card = container.querySelector<HTMLElement>('[data-testid="workbench-tool-card"]')!;
    expect(card.textContent).toContain('pblV3.toolDetails.readOpening');
    expect(card.textContent).toContain('color');
    expect(card.textContent).not.toMatch(/read_opening_discussion|opening-session|I sort by color/);
    await act(async () => card.querySelector('button')!.click());
    expect(card.textContent).toContain('I sort by color.');
    expect(card.textContent).toContain('opening-session');
    expect(card.textContent).toContain('17');
    expect(card.textContent).toContain('learner');
  } finally {
    await act(async () => root.unmount());
  }
});

it('resolves saved plan labels by milestone in both the live transcript and its history', async () => {
  const entry = (
    milestoneId: string,
    milestoneIndex: number,
    stageIndex: number,
    step = 'plan',
  ) => ({
    id: `${milestoneId}-${stageIndex}-${step}`,
    speaker: 'planner' as const,
    parts: [],
    boundary: {
      milestoneId,
      milestoneTitle: milestoneId,
      milestoneIndex,
      stageIndex,
      total: 4,
      step,
    },
  });
  const entries = [
    entry('new', 0, 1),
    entry('old', 1, 2),
    entry('unknown', 0, 1),
    entry('new', 0, 2),
    entry('new', 0, 1, 'teaching'),
  ];
  const view = {
    id: 'study',
    state: { position: { milestoneIndex: 0, stageIndex: 1 } },
    actions: [],
    conversation: entries,
    conversationHistory: [{ sessionId: 'planner', through: 5, role: 'planner' }],
    milestones: [
      {
        id: 'new',
        title: 'New',
        stages: ['learnAndDecide', 'planImplementation', 'implementAndTest', 'recapAndQuiz'],
      },
      {
        id: 'old',
        title: 'Old',
        stages: ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'],
      },
    ],
  } as unknown as LearningView;
  vi.stubGlobal('fetch', async () =>
    Response.json({ through: 5, nextBefore: null, conversation: entries }),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  const steps = () =>
    Array.from(container.querySelectorAll('[role=separator]'), (el) =>
      el.textContent?.split('pblV3.journey.steps.').at(-1),
    );
  const expected = ['planImplementation', 'plan', 'plan', 'plan', 'teaching'];
  try {
    await act(async () =>
      root.render(createElement(LearningConversation, { view, actionsDisabled: false, sent: 0 })),
    );
    expect(steps()).toEqual(expected);
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
    expect(steps()).toEqual([...expected, ...expected]);
  } finally {
    await act(async () => root.unmount());
  }
});

it('loads only on demand, freezes the cursor across SSE changes and preserves earlier pages on errors', async () => {
  const requests: { url: URL; signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (url: string, options: { signal: AbortSignal }) =>
        new Promise<Response>((resolve) =>
          requests.push({ url: new URL(url, 'http://localhost'), signal: options.signal, resolve }),
        ),
    ),
  );
  const container = document.createElement('div');
  container.dataset.pblV3Portal = '';
  const root = createRoot(container);
  const render = (through: number) =>
    root.render(
      createElement(ConversationHistory, {
        id: 'study',
        sources: [
          { sessionId: 'coder', through, role: 'coder', milestoneId: 'current' },
          { sessionId: 'earlier-coder', through: 17, role: 'coder', milestoneId: 'earlier' },
        ],
        milestones: [
          { id: 'earlier', title: 'Earlier milestone' },
          { id: 'current', title: 'Current milestone' },
        ],
        renderEntry: (entry) => createElement('p', null, entry.id),
      }),
    );
  const click = async (label: string) =>
    act(async () => {
      const button = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === label,
      );
      if (!button) throw new Error(`Missing ${label}`);
      button.click();
    });
  try {
    await act(async () => render(100));
    expect(requests).toHaveLength(0);
    await click('pblV3.history.title');
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(requests).toHaveLength(1);
    expect(mocks.container).toBe(container);
    expect(requests[0].url.searchParams.get('through')).toBe('100');
    await act(async () =>
      requests[0].resolve(
        Response.json({
          through: 100,
          nextBefore: 50,
          conversation: [{ id: 'newer', speaker: 'coder', parts: [] }],
        }),
      ),
    );
    expect(container.textContent).toContain('newer');
    await act(async () => render(200));
    expect(requests).toHaveLength(1);
    expect(container.textContent).toContain('newer');
    await click('pblV3.history.older');
    expect(requests[1].url.searchParams.get('through')).toBe('100');
    expect(requests[1].url.searchParams.get('before')).toBe('50');
    await act(async () => requests[1].resolve(new Response('', { status: 503 })));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('newer');
    await click('common.retry');
    await act(async () =>
      requests[2].resolve(
        Response.json({
          through: 100,
          nextBefore: null,
          conversation: [{ id: 'older', speaker: 'coder', parts: [] }],
        }),
      ),
    );
    expect(container.textContent!.indexOf('older')).toBeLessThan(
      container.textContent!.indexOf('newer'),
    );
    await click('close');
    await click('pblV3.history.title');
    expect(requests[3].url.searchParams.get('through')).toBe('200');
    await click('close');
    expect(requests[3].signal.aborted).toBe(true);
    await act(async () =>
      requests[3].resolve(
        Response.json({
          through: 200,
          nextBefore: null,
          conversation: [{ id: 'late', speaker: 'coder', parts: [] }],
        }),
      ),
    );
    expect(container.textContent).not.toContain('late');
    await click('pblV3.history.title');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Earlier milestone"] button')!
        .click(),
    );
    expect(requests[4].signal.aborted).toBe(true);
    expect(requests[5].url.searchParams.get('sessionId')).toBe('earlier-coder');
    expect(requests[5].url.searchParams.get('through')).toBe('17');
  } finally {
    await act(async () => root.unmount());
  }
});

it('renders one complete tool and one question after loading the older fragment', async () => {
  const question = { kind: 'text' as const, id: 'question-1-help', text: 'Which requirement?' };
  const tool = {
    kind: 'tool' as const,
    id: 'tool-1-help',
    name: 'request_learner_help',
    action: 'tool' as const,
  };
  const newer = {
    through: 100,
    nextBefore: 50,
    conversation: [
      {
        id: 'newer',
        speaker: 'coder',
        parts: [{ ...tool, status: 'succeeded', result: { answer: 'done' } }, question],
      },
    ],
  };
  const older = {
    through: 100,
    nextBefore: null,
    conversation: [
      {
        id: 'older',
        speaker: 'coder',
        parts: [
          { ...tool, status: 'interrupted', args: { question: 'Which requirement?' } },
          question,
        ],
      },
    ],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValueOnce(Response.json(newer)).mockResolvedValueOnce(Response.json(older)),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(ConversationHistory, {
          id: 'study',
          sources: [{ sessionId: 'coder', through: 100, role: 'coder' }],
          renderEntry: (entry) => createElement('p', null, JSON.stringify(entry.parts)),
        }),
      ),
    );
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
    const olderButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'pblV3.history.older',
    )!;
    await act(async () => olderButton.click());
    expect(container.textContent!.split('tool-1-help')).toHaveLength(2);
    expect(container.textContent!.split('question-1-help')).toHaveLength(2);
    expect(container.textContent).toContain('"status":"succeeded"');
    expect(container.textContent).not.toContain('"status":"interrupted"');
    expect(container.textContent).toContain('"args"');
    expect(container.textContent).toContain('"result"');
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  { journey: 'four-stage' as const, display: 'mentor', avatar: '/avatars/teacher.png' },
  { journey: undefined, display: 'discussion', avatar: '/avatars/curious.png' },
])(
  'labels the opening in live and saved turns for journey=$journey',
  async ({ journey, display, avatar }) => {
    const entry = {
      id: 'opening',
      speaker: 'discussion',
      parts: [{ kind: 'text', id: 'sentence', text: 'Which option would you like to try?' }],
    };
    const view = {
      id: 'study',
      role: 'mentor',
      state: { journey, position: { milestoneIndex: 0, stageIndex: 3 } },
      explainBoard: {},
      actions: [],
      conversation: [entry],
      conversationHistory: [
        { sessionId: 'opening-session', role: 'discussion', through: 8, milestoneId: 'first' },
        { sessionId: 'project-session', role: 'mentor', through: 30 },
      ],
      milestones: [{ id: 'first', title: 'First milestone', stages: [] }],
    } as unknown as LearningView;
    const fetchPage = vi.fn(async () =>
      Response.json({ through: 8, nextBefore: null, conversation: [entry] }),
    );
    vi.stubGlobal('fetch', fetchPage);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(createElement(LearningConversation, { view, actionsDisabled: false, sent: 0 })),
      );
      await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
      expect(fetchPage).toHaveBeenCalledWith(
        expect.stringContaining('sessionId=opening-session&through=8'),
        expect.anything(),
      );
      const labels = Array.from(
        container.querySelectorAll('button[aria-pressed]'),
        (button) => button.textContent,
      );
      expect(labels).toEqual(
        journey
          ? [
              'pblV3.roles.mentor · pblV3.journey.steps.learnAndDecide',
              'pblV3.roles.mentor · pblV3.journey.steps.recapAndQuiz',
            ]
          : ['pblV3.roles.discussion', 'pblV3.roles.mentor'],
      );
      const personas = container.querySelectorAll('[data-testid=pbl-agent-persona]');
      expect(personas).toHaveLength(2);
      for (const persona of personas) {
        expect(persona.textContent).toContain(`pblV3.personas.${display}`);
        expect(persona.querySelector('img')?.getAttribute('src')).toBe(avatar);
      }
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('keeps learner-stopped replies distinct from failures and copies only their visible Markdown across history', async () => {
  const body = 'Read this. The next sentence was still buffered.';
  const shown = 'Read this.';
  const parts = [{ kind: 'text' as const, id: 'body', text: body }];
  const cursor = { replyId: 'first:turn-3', partId: 'body', offset: shown.length };
  const paused = {
    id: 'turn-3',
    speaker: 'planner' as const,
    status: 'cancelled' as const,
    pausedByLearner: true as const,
    displayCursor: cursor,
    parts,
  };
  const completed = {
    ...paused,
    pausedByLearner: undefined,
    status: 'succeeded' as const,
    displayCursor: { ...cursor, replyId: 'second:turn-3' },
    continuationStart: 1,
  };
  const view = {
    id: 'study',
    state: { journey: 'four-stage', position: { milestoneIndex: 0, stageIndex: 1 } },
    actions: [],
    conversation: [
      // A learner stop can reach the screen while the worker is still draining.
      { ...paused, id: cursor.replyId, status: 'running' },
      { id: 'empty', speaker: 'planner', status: 'cancelled', pausedByLearner: true, parts: [] },
      { id: 'cancelled', speaker: 'planner', status: 'cancelled', parts: [] },
      { id: 'failed', speaker: 'planner', status: 'failed', failure: 'timeout', parts: [] },
    ],
    conversationHistory: ['first', 'second'].map((sessionId) => ({
      sessionId,
      through: 10,
      role: 'planner',
    })),
  } as unknown as LearningView;
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json({
      through: 10,
      nextBefore: null,
      conversation: [url.includes('sessionId=first') ? paused : completed],
    }),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(createElement(LearningConversation, { view, sent: 0, actionsDisabled: false })),
    );
    const entry = (id: string) => container.querySelector(`[data-turn-id="${id}"]`);
    expect(entry(cursor.replyId)?.querySelector('[role="status"]')).toBeNull();
    expect(entry('empty')).toBeNull();
    expect(entry('cancelled')?.textContent).toContain('pblV3.run.cancelled');
    expect(entry('failed')?.textContent).toContain('pblV3.run.timeout');
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
    const rows = container.querySelectorAll('[data-turn-id="first:turn-3"]');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelector('.pbl-teaching-prose')?.textContent).toBe(shown);
      await act(async () => row.querySelector<HTMLButtonElement>('button')!.click());
    }
    expect(writeText.mock.calls).toEqual([[shown], [shown]]);
    await act(async () =>
      container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')[1].click(),
    );
    expect(
      container.querySelector('[data-turn-id="second:turn-3"] .pbl-teaching-prose')?.textContent,
    ).toBe(body);
    expect(
      container.querySelector('[data-turn-id="first:turn-3"] .pbl-teaching-prose')?.textContent,
    ).toBe(shown);
  } finally {
    await act(async () => root.unmount());
  }
});
