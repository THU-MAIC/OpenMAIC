// @vitest-environment jsdom
import { act, createElement, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { NarrationProgress, NarrationTarget } from '@/lib/pbl/v3/narration';
import type { LearningSnapshot } from '@/lib/pbl/v3/event-stream';
import type { LearningView } from '@/lib/pbl/v3/types';
import { sandboxErrorMessage } from '@/lib/sandbox/error-message';
import type { AudioIndicatorState } from '@/components/roundtable/audio-indicator';
import { useSettingsStore } from '@/lib/store/settings';

const mocks = vi.hoisted(() => ({
  t: (key: string, values?: Record<string, unknown>) =>
    key === 'pblV3.testResult.count' ? `${values?.passed}/${values?.total} passed` : key,
  stream: 'connected',
  renderCompanion: false,
  renderTranscript: false,
  useRealNarration: false,
  voiceEnded: false,
  audio: (_agent: string | null, _state: AudioIndicatorState) => {},
  speak: vi.fn(),
  narrationFailed: false,
  narrationPlaying: false,
  retryNarration: vi.fn(),
  pauseNarration: vi.fn(),
  dirty: (_dirty: boolean) => {},
  receive: (_snapshot: LearningSnapshot) => {},
  board: (_show: boolean) => {},
  point: (_target: NarrationTarget | null) => {},
  // The companion reports how far the telling of the live reply has got.
  told: (_told: NarrationProgress | null) => {},
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: mocks.t, locale: 'en-US' }) }));
vi.mock('@/lib/hooks/use-theme', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
vi.mock('@/lib/store/stage', () => ({ useStageStore: () => 'stage' }));
vi.mock('@/components/scene-renderers/pbl/v3/activity-provider', () => ({
  usePblActivityGeneration: () => 1,
}));
vi.mock('@/components/scene-renderers/pbl/v3/use-learning-stream', () => ({
  useLearningStream: (_id: string, receive: typeof mocks.receive) => {
    mocks.receive = receive;
    return { status: mocks.stream };
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/workspace-frame', () => ({
  WorkspaceFrame: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-split', () => ({
  WorkbenchSplit: ({
    overlay,
    assistant,
    showAssistant,
    workspace,
    assistantWindow,
    floatingFace,
    hasFaceFooter,
  }: {
    hasFaceFooter?: boolean;
    assistantWindow?: boolean;
    floatingFace?: ReactNode;
    overlay?: ReactNode;
    assistant: ReactNode;
    showAssistant: boolean;
    workspace: ReactNode;
  }) =>
    createElement(
      'div',
      { 'data-face-footer': hasFaceFooter },
      overlay,
      assistantWindow && floatingFace,
      (!mocks.renderCompanion || showAssistant) && assistant,
      workspace,
    ),
}));
vi.mock('@/components/scene-renderers/pbl/v3/companion-layer', async (importOriginal) => {
  const { CompanionLayer } =
    await importOriginal<typeof import('@/components/scene-renderers/pbl/v3/companion-layer')>();
  return {
    CompanionLayer: (props: Parameters<typeof CompanionLayer>[0]) => {
      mocks.told = props.onTold ?? (() => {});
      return mocks.renderCompanion ? createElement(CompanionLayer, props) : null;
    },
  };
});
vi.mock('@/lib/hooks/use-discussion-tts', () => ({
  useDiscussionTTS: ({ onAudioStateChange }: { onAudioStateChange: typeof mocks.audio }) => {
    mocks.audio = onAudioStateChange;
    return {
      cleanup: () => {},
      pause: () => mocks.audio(null, 'idle'),
      resume: () => mocks.audio(null, 'playing'),
      handleSegmentSealed: mocks.speak,
      shouldHold: () => ({ holding: !mocks.voiceEnded, segmentDone: 0 }),
    };
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/use-narration', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/components/scene-renderers/pbl/v3/use-narration')>();
  type LessonProps = Parameters<typeof original.Narrated>[0];
  function LiveLesson({ children, conversation, stageKey, ...options }: LessonProps) {
    const narration = original.useNarration(conversation, stageKey, options);
    useEffect(() => {
      mocks.narrationPlaying = narration.playing;
    }, [narration.playing]);
    return children(narration);
  }
  return {
    Narrated: (props: LessonProps) => {
      if (mocks.useRealNarration) return createElement(LiveLesson, props);
      const { children, onBoard, onPoint, resumableNarration } = props;
      mocks.board = onBoard!;
      mocks.point = onPoint!;
      const failed = resumableNarration && mocks.narrationFailed;
      const render = children as (narration: object) => ReactNode;
      return render({
        beginRetry: () => () => {},
        playing: !!failed || mocks.narrationPlaying,
        paused: !!failed,
        failedNarration: failed ? { messageId: 'reply' } : null,
        retryNarration: mocks.retryNarration,
        togglePause: mocks.pauseNarration,
        tools: [],
      });
    },
  };
});
vi.mock('@/components/scene-renderers/pbl/v3/narration-bubble', () => ({
  NarrationBubble: () => null,
}));
vi.mock('@/components/whiteboard/whiteboard-canvas', () => ({ WhiteboardCanvas: () => null }));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-panel', () => ({
  LearningWorkbenchPanel: ({ onDirtyChange }: { onDirtyChange: typeof mocks.dirty }) => {
    mocks.dirty = onDirtyChange;
    return null;
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/learning-panels', () => ({
  LearningPanels: () => null,
}));
vi.mock('@/components/scene-renderers/pbl/v3/conversation-scroll', () => ({
  ConversationViewport: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/scene-renderers/pbl/v3/conversation', async (importOriginal) => {
  const { LearningConversation } =
    await importOriginal<typeof import('@/components/scene-renderers/pbl/v3/conversation')>();
  return {
    LearningConversation: (props: Parameters<typeof LearningConversation>[0]) =>
      mocks.renderTranscript ? createElement(LearningConversation, props) : null,
  };
});
import { PBLV3Workspace } from '@/components/scene-renderers/pbl/v3/workspace';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement;
let sequence = 0;
let commands: { id: string; type: string; evaluationId?: string }[];
function study(extra: Partial<LearningView> = {}) {
  return {
    id: `exit-${sequence++}`,
    revision: 1,
    state: {
      status: 'waiting_for_student',
      milestones: [{ milestoneId: 'first', status: 'active' }],
      position: { milestoneId: 'first', milestoneIndex: 0, stageIndex: 2 },
      collected: { first: { decisions: [], openedStages: [2] } },
    },
    environment: { ready: true },
    stage: { kind: 'produce', agent: 'coder', writes: 'code' },
    role: 'coder',
    milestones: [
      { id: 'first', title: 'First', stages: ['teaching', 'dialogue', 'code', 'tests'] },
    ],
    actions: ['chat', 'edit', 'next'],
    busy: false,
    decisions: [],
    questions: [],
    messages: [],
    files: [],
    conversation: [],
    roleRun: null,
    evaluation: null,
    ...extra,
  } as unknown as LearningView;
}
/**
 * The server holds `view`. Its selected command can be held pending or refused.
 */
async function mount(
  view: LearningView,
  refuse?: string,
  hold?: Promise<void>,
  commandType = 'next',
  commandResult?: { alreadyStarted: true },
) {
  commands = [];
  const response = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init?.body) return response(view);
      const body = JSON.parse(String(init.body));
      if (body.action === 'open') return response(view);
      commands.push(body.command);
      if (body.command.type === commandType) await hold;
      if (body.command.type === commandType && refuse)
        return response(
          { error: { code: 'SANDBOX_CONFLICT', reason: refuse, message: 'Refused.' } },
          409,
        );
      return response({
        view,
        result: body.command.type === commandType ? commandResult : undefined,
      });
    }),
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(PBLV3Workspace, { sceneId: 'scene' })));
}
async function openTaskDrawer() {
  const toggle = container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  await act(async () => toggle.click());
  const drawer = container.querySelector<HTMLElement>('.pbl-task-drawer')!;
  expect(document.activeElement).toBe(drawer);
  return drawer;
}
const bar = () => container.querySelector('[data-testid="pbl-advance-bar"]');
const exit = () => bar()?.querySelector('button') ?? null;
const publish = (view: LearningView) => act(async () => mocks.receive({ view, workbench: null }));
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  mocks.stream = 'connected';
  mocks.renderCompanion = false;
  mocks.renderTranscript = false;
  mocks.narrationFailed = false;
  mocks.narrationPlaying = false;
  mocks.useRealNarration = false;
  mocks.voiceEnded = false;
  mocks.speak.mockClear();
  mocks.retryNarration.mockClear();
  mocks.pauseNarration.mockClear();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

it('holds the exit in the pane until the companion has told the reply that opened it', async () => {
  await mount(study({ explainBoard: { whiteboard: null, lastSeq: null } }));
  // The server already allows the exit, but the reply is only part told.
  await act(async () => mocks.told({ id: 'reply', part: 0, said: 0.4 }));
  expect(bar()).toBeNull();
  expect(container.textContent).toContain('pblV3.journey.hints.code');
  await act(async () => mocks.told(null));
  expect(exit()!.disabled).toBe(false);
  await act(async () => exit()!.click());
  expect(commands.map((command) => command.type)).toEqual(['next']);
});

it('holds the exit in the pane while the companion is still producing a reply', async () => {
  await mount(study({ explainBoard: { whiteboard: null, lastSeq: null }, busy: true }));
  expect(bar()).toBeNull();
});

it('shows the exit as soon as the server allows it where no companion tells the reply', async () => {
  await mount(study());
  expect(exit()!.disabled).toBe(false);
});

it.each([
  ['a later step follows', ['teaching', 'dialogue', 'code', 'tests'], 'next'],
  ['the project ends here', ['teaching', 'dialogue', 'code'], 'finish'],
] as const)('says what the exit is doing while it is on its way: %s', async (_, stages, action) => {
  let answer = () => {};
  const hold = new Promise<void>((resolve) => {
    answer = () => resolve();
  });
  await mount(
    study({ milestones: [{ id: 'first', title: 'First', optional: false, stages: [...stages] }] }),
    undefined,
    hold,
  );
  await act(async () => exit()!.click());
  expect(
    container.querySelector('[data-testid="pbl-pending-action"]')!.getAttribute('data-action'),
  ).toBe(action);
  expect(container.textContent).toContain(`pblV3.pendingActions.${action}`);
  await act(async () => answer());
  expect(container.querySelector('[data-testid="pbl-pending-action"]')).toBeNull();
});

it.each(['PBL_EXIT_ARTIFACT_UNCHANGED', 'PBL_EXIT_PLAN_CHANGED', 'PBL_EXIT_BUILD_REQUIRED'])(
  'tells the learner why the exit was refused and leaves it there to use again (%s)',
  async (reason) => {
    await mount(study(), reason);
    await act(async () => exit()!.click());
    const alert = container.querySelector('[role="alert"]')!;
    const message = sandboxErrorMessage({ reason });
    // Each refusal has its own words, not the generic failure.
    expect(message).not.toBe(sandboxErrorMessage({ reason: 'SOMETHING_ELSE' }));
    expect(alert.textContent).toContain(message);
    expect(exit()!.disabled).toBe(false);
    await act(async () => exit()!.click());
    expect(commands.map((command) => command.type)).toEqual(['next', 'next']);
  },
);

function fourStageStudy(index: number, extra: Partial<LearningView> = {}) {
  const view = study(extra);
  view.state.journey = 'four-stage';
  view.state.position.stageIndex = index;
  view.state.collected.first.openedStages = [index];
  view.milestones![0].stages = [
    'learnAndDecide',
    'planImplementation',
    'implementAndTest',
    'recapAndQuiz',
  ];
  return view;
}

function discussionToPlanner() {
  const first = fourStageStudy(0, {
    explainBoard: { whiteboard: null, lastSeq: null },
    role: 'discussion',
    actions: ['next'],
  });
  const planner: LearningView = {
    ...first,
    revision: 2,
    state: { ...first.state, position: { ...first.state.position, stageIndex: 1 } },
    stage: {
      kind: 'produce',
      agent: 'planner',
      writes: 'plan',
      reads: ['decisions'],
      reviewRequired: true,
      studentActions: ['chat', 'next'],
    },
    role: 'planner',
    actions: [],
    needsOpening: true,
    roleRun: null,
  };
  const queued: LearningView = {
    ...planner,
    revision: 3,
    busy: true,
    needsOpening: false,
    roleRun: { status: 'queued', failure: null, canRetry: false },
  };
  return { first, planner, queued };
}

it('keeps compact advancement in place and recovers a refused opening in all three layouts', async () => {
  mocks.renderCompanion = true;
  const { first, planner, queued } = discussionToPlanner();
  await mount(first);
  const received: { type: string; id: string }[] = [];
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return Response.json(planner);
    const { command } = JSON.parse(String(init.body));
    received.push(command);
    if (command.type === 'next') return Response.json({ view: planner });
    if (received.length === 2)
      return Response.json(
        { error: { reason: 'STUDY_BUSY', code: 'SANDBOX_CONFLICT' } },
        { status: 409 },
      );
    return Response.json({ view: queued });
  });
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  await act(async () => button('pbl-companion-continue')!.click());
  expect(button('pbl-companion-avatar')?.getAttribute('aria-expanded')).toBe('false');
  expect(button('pbl-companion-recovery')?.textContent).toBe('pblV3.retryOpening');
  expect(
    container.querySelector('.pbl-compact-indicator [role="status"]')?.textContent ??
      container.textContent,
  ).toContain('pblV3.compactActivity.openingFailed');
  for (const toggle of ['pbl-companion-avatar', 'pbl-assistant-dock']) {
    await act(async () => button(toggle)!.click());
    const notice = container.querySelector('.pbl-recovery-notice')!;
    expect(notice.textContent).toContain(sandboxErrorMessage({ reason: 'STUDY_BUSY' }));
    expect(notice.querySelector('button')?.disabled).toBe(false);
  }
  await act(async () =>
    container.querySelector<HTMLButtonElement>('.pbl-recovery-notice button')!.click(),
  );
  expect(received.map((c) => c.type)).toEqual(['next', 'begin', 'begin']);
  expect(received[2]).toEqual(received[1]);
  expect(container.querySelector('.pbl-recovery-notice')).toBeNull();
});

it.each(['next', 'begin'])(
  'withdraws the retry when the %s acknowledgement is lost but the planner is already queued',
  async (lost) => {
    mocks.renderCompanion = true;
    const { first, planner, queued } = discussionToPlanner();
    await mount(first);
    const received: string[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      if (!init?.body) return Response.json(queued);
      const { command } = JSON.parse(String(init.body));
      received.push(command.type);
      if (command.type === lost) throw new TypeError('Connection lost after commit');
      return Response.json({ view: planner });
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-continue"]')!.click(),
    );
    expect(received).toEqual(lost === 'next' ? ['next'] : ['next', 'begin']);
    expect(container.querySelector('[data-status-action="command"]')).toBeNull();
    expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="pbl-companion-avatar"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
  },
);

it('retries an unstarted planner opening from the toolbar with the refreshed revision', async () => {
  mocks.renderCompanion = true;
  const { first, planner, queued } = discussionToPlanner();
  await mount(first);
  const refreshed = { ...planner, revision: planner.revision + 1 };
  const attempts: { id: string; revision: number }[] = [];
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return Response.json(refreshed);
    const { command } = JSON.parse(String(init.body));
    if (command.type === 'next') return Response.json({ view: planner });
    expect(command.type).toBe('begin');
    attempts.push(command);
    if (attempts.length === 1)
      return Response.json(
        { error: { code: 'SANDBOX_CONFLICT', reason: 'STUDY_BUSY' } },
        { status: 409 },
      );
    return Response.json({ view: { ...queued, revision: refreshed.revision + 1 } });
  });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-continue"]')!.click(),
  );
  const retry = container.querySelector<HTMLButtonElement>('[data-status-action="command"]')!;
  expect(retry.textContent).toContain('pblV3.retryOpening');
  expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).not.toBeNull();
  await act(async () => retry.click());
  expect(attempts.map((command) => command.revision)).toEqual([
    planner.revision,
    refreshed.revision,
  ]);
  expect(attempts[1]!.id).not.toBe(attempts[0]!.id);
  expect(container.querySelector('[data-status-action="command"]')).toBeNull();
  expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).toBeNull();
});

it('offers one local narration retry in the avatar, window and dock without interrupting the learner', async () => {
  mocks.renderCompanion = true;
  mocks.narrationPlaying = true;
  const view = fourStageStudy(1, {
    role: 'planner',
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const controls = () =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="pbl-narration-retry"]'),
    );
  const click = (id: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
  const field = container.querySelector<HTMLTextAreaElement>(
    '[data-testid="pbl-avatar-composer"] textarea',
  )!;
  await act(async () => field.focus());
  expect(controls()).toHaveLength(0);
  expect(
    container.querySelector('.pbl-compact-status [aria-label="pblV3.assistant.pause"]'),
  ).toBeNull();
  mocks.narrationFailed = true;
  await publish({ ...view, revision: 2 });
  expect(document.activeElement).toBe(field);
  for (const layout of ['avatar', 'window', 'dock']) {
    if (layout === 'window') await click('pbl-companion-avatar');
    if (layout === 'dock') await click('pbl-assistant-dock');
    expect(controls()).toHaveLength(1);
    const [retry] = controls();
    expect(retry.textContent).toContain('pblV3.assistant.retryNarration');
    expect(retry.closest('[hidden], [inert], button button')).toBeNull();
    expect(retry.closest('.pbl-compact-status') !== null).toBe(layout === 'avatar');
    expect(container.querySelector('[aria-label="pblV3.assistant.resume"]')).toBeNull();
    expect(container.querySelector('[aria-label="pblV3.assistant.pause"]')).toBeNull();
    await act(async () => {
      retry.focus();
      expect(document.activeElement).toBe(retry);
      retry.click();
    });
    const announcement = Array.from(container.querySelectorAll('[role="status"]')).filter((node) =>
      node.textContent?.includes('pblV3.assistant.narrationFailed'),
    );
    expect(announcement).toHaveLength(1);
  }
  expect(mocks.retryNarration).toHaveBeenCalledTimes(3);
  expect(mocks.pauseNarration).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  mocks.narrationFailed = false;
  await publish({ ...view, revision: 3 });
  expect(controls()).toHaveLength(0);
  expect(container.querySelector('[aria-label="pblV3.assistant.pause"]')).toBeNull();
});

it('lets the learner reopen the whiteboard during a code or preview pointer', async () => {
  mocks.renderCompanion = true;
  await mount(
    fourStageStudy(2, {
      files: ['src/app.ts'],
      application: { title: 'Preview', description: 'Running application' },
      explainBoard: { whiteboard: null, lastSeq: null },
    }),
  );
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="pbl-board-toggle"]')!;
  const expectBoard = (visible: boolean) => {
    expect(toggle.getAttribute('aria-pressed')).toBe(String(visible));
    expect(!!container.querySelector('[data-testid="pbl-explain-board"]')).toBe(visible);
  };
  expectBoard(false);
  await act(async () => mocks.board(true));
  expectBoard(true);

  await act(async () => mocks.point({ path: 'src/app.ts', line: 1, pointer: 'laser' }));
  expectBoard(false);
  await act(async () => toggle.click());
  expectBoard(true);
  await act(async () => mocks.point({ selector: '#todo', pointer: 'spotlight' }));
  expectBoard(false);
  await act(async () => toggle.click());
  expectBoard(true);

  // Once the learner switches it off, new writing waits for them to reopen it.
  await act(async () => toggle.click());
  await act(async () => mocks.board(true));
  expectBoard(false);
  await act(async () => toggle.click());
  expectBoard(true);

  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="whiteboard-minimize"]')!.click(),
  );
  expectBoard(false);
  await act(async () => mocks.board(true));
  expectBoard(true);
});

it('keeps the whiteboard unavailable until the first opening begins', async () => {
  const view = fourStageStudy(0, {
    needsOpening: true,
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="pbl-board-toggle"]')!;
  expect(toggle.disabled).toBe(true);
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  await publish({ ...view, revision: 2, needsOpening: false });
  expect(toggle.disabled).toBe(false);
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
});

it.each(['avatar', 'window', 'docked', 'without board'] as const)(
  'offers guided learning as a normal first follow-up in the %s layout',
  async (layout) => {
    mocks.renderCompanion = layout !== 'without board';
    const delivered = fourStageStudy(0, {
      stage: {
        kind: 'dialogue',
        agent: 'discussion',
        collects: 'decisions',
        reads: [],
        studentActions: ['chat', 'decide', 'next'],
      },
      role: 'discussion',
      actions: ['chat', 'decide'],
      decisions: [choice],
      explainBoard: mocks.renderCompanion ? { whiteboard: null, lastSeq: null } : undefined,
      conversation: [
        { id: 'previous-milestone', speaker: 'user', inputId: 1, parts: [] },
        { id: 'while-paused', speaker: 'user', inputId: 7, currentStage: true, parts: [] },
        { id: 'resumed-opening', speaker: 'discussion', inputId: 9, currentStage: true, parts: [] },
      ],
    });
    const paused = structuredClone(delivered);
    paused.state.collected.first.openedStages = [];
    paused.canResumeOpening = true;
    const guide = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="pblV3.guideFromBeginning"]');
    let accepted!: () => void;
    await mount(paused, undefined, new Promise<void>((resolve) => (accepted = resolve)), 'chat');
    if (layout === 'window' || layout === 'docked') {
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
      );
      if (layout === 'docked')
        await act(async () =>
          container.querySelector<HTMLButtonElement>('[data-testid="pbl-assistant-dock"]')!.click(),
        );
    }
    expect(guide()).toBeNull();
    await publish({ ...delivered, revision: 2 });
    if (layout === 'avatar') {
      expect(guide()).toBeNull();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-task"]')!.click(),
      );
      expect(
        container
          .querySelector('[data-testid="pbl-companion-avatar"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('true');
      expect(
        container.querySelector('[data-pbl-tour="task-trigger"]')?.getAttribute('aria-expanded'),
      ).toBe('true');
    } else {
      expect(container.querySelector('[data-testid="pbl-decision-response"]')).toBeNull();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!.click(),
      );
    }
    const choiceButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-decision-response"] button',
    )!;
    await act(async () => choiceButton.click());
    const draft = 'I have a different question.';
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="pbl-learner-composer"] textarea',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        input,
        draft,
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const reply = guide()!;
    expect(reply.disabled).toBe(false);
    await act(async () => {
      reply.click();
      reply.click();
    });
    expect(commands).toMatchObject([{ type: 'chat', text: 'pblV3.guideFromBeginning' }]);
    expect(guide()).toBeNull();
    await act(async () => accepted());
    await publish({
      ...delivered,
      revision: 3,
      conversation: [
        { id: 'follow-up', speaker: 'user', inputId: 12, currentStage: true, parts: [] },
        { id: 'reply', speaker: 'discussion', inputId: 12, currentStage: true, parts: [] },
      ],
    });
    expect(guide()).toBeNull();
    expect(input.value).toBe(draft);
    expect(choiceButton.getAttribute('aria-pressed')).toBe('true');
  },
);

it('shares the avatar draft with the pane and submits it in place, including during IME composition', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(1, {
    role: 'planner',
    actions: ['chat', 'next'],
    planApprovalHash: 'a'.repeat(64),
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const compact = () =>
    container.querySelector<HTMLElement>('[data-testid="pbl-avatar-composer"]')!;
  const field = () => compact().querySelector('textarea')!;
  const click = (id: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
  expect(compact().dataset.expanded).toBe('false');
  const advance = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-companion-continue"]',
  )!;
  expect(advance.closest('.pbl-avatar-footer')).toBe(compact().closest('.pbl-avatar-footer'));
  expect(advance.closest('form')).toBeNull();
  await act(async () => field().focus());
  expect(compact().dataset.expanded).toBe('true');
  const draft = 'Why save this draft?';
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field(),
      draft,
    );
    field().dispatchEvent(new Event('input', { bubbles: true }));
    field().blur();
  });
  expect(compact().dataset.expanded).toBe('true');
  expect(container.querySelector('[data-testid="pbl-companion-continue"]')).toBeTruthy();
  await click('pbl-companion-avatar');
  expect(
    container.querySelector<HTMLTextAreaElement>('[data-testid="pbl-learner-composer"] textarea')
      ?.value,
  ).toBe(draft);
  await click('pbl-assistant-close');
  expect(field().value).toBe(draft);
  await act(async () => {
    field().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
    );
  });
  expect(commands).toHaveLength(0);
  await act(async () => {
    field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(commands).toMatchObject([{ type: 'chat', text: draft }]);
  expect(field().value).toBe('');
  expect(compact().dataset.expanded).toBe('false');
  expect(
    container.querySelector('[data-testid="pbl-companion-avatar"]')?.getAttribute('aria-expanded'),
  ).toBe('false');
  expect(container.querySelector('[data-testid="pbl-companion-speech"]')).toBeNull();
  // With an unsent draft, the adjacent next action must never submit the form.
  await act(async () => {
    field().focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field(),
      'Unsent question',
    );
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('pbl-companion-continue');
  expect(commands).toMatchObject([
    { type: 'chat', text: draft },
    { type: 'next', expectedHash: view.planApprovalHash },
  ]);
  expect(
    container.querySelector('[data-testid="pbl-companion-avatar"]')?.getAttribute('aria-expanded'),
  ).toBe('false');
});

it.each(['avatar', 'window', 'docked'] as const)(
  'stops the observed reply and resumes it from the same composer in %s mode',
  async (mode) => {
    mocks.renderCompanion = true;
    const turn = { sessionId: 'planner', inputSeq: 11 };
    const view = fourStageStudy(1, {
      role: 'planner',
      busy: true,
      activeTeachingTurn: turn,
      actions: ['chat'],
      roleRun: { status: 'running', failure: null, canRetry: false },
      explainBoard: { whiteboard: null, lastSeq: null },
    });
    await mount(view);
    const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector);
    if (mode !== 'avatar') {
      await act(async () => button('[data-testid="pbl-companion-avatar"]')!.click());
      if (mode === 'docked')
        await act(async () => button('[data-testid="pbl-assistant-dock"]')!.click());
    }
    const stop = button('[data-stop]')!;
    expect(stop.closest('[inert]')).toBeNull();
    if (mode === 'avatar')
      expect(stop.closest('[data-resting-action]')?.getAttribute('data-expanded')).toBe('false');
    expect(stop.disabled).toBe(false);
    await act(async () => stop.click());
    expect(commands).toMatchObject([{ type: 'cancel', expectedTurn: turn }]);
    expect(container.textContent).not.toContain('pblV3.resumeOpening');
    const paused: LearningView = {
      ...view,
      revision: 2,
      busy: false,
      canResumeOpening: true,
      activeTeachingTurn: undefined,
      roleRun: {
        status: 'cancelled',
        failure: null,
        canRetry: true,
        pausedByLearner: true,
        pausedTurn: turn,
      },
    };
    await publish(paused);
    expect(container.textContent).not.toContain('pblV3.resumeOpening');
    const resume = button('[data-resume-reply]')!;
    expect(resume.getAttribute('aria-label')).toBe('pblV3.resumeReply');
    expect(resume.closest('[inert]')).toBeNull();
    expect(
      container.querySelector('.pbl-recovery-notice, [data-testid="pbl-companion-recovery"]'),
    ).toBeNull();
    await act(async () => resume.click());
    expect(commands).toMatchObject([{ type: 'cancel' }, { type: 'retry', expectedTurn: turn }]);
    await publish({ ...view, revision: 3, activeTeachingTurn: { ...turn, inputSeq: 14 } });
    expect(button('[data-resume-reply]')).toBeNull();
    await act(async () => button('[data-stop]')!.click());
    expect(commands.at(-1)).toMatchObject({
      type: 'cancel',
      expectedTurn: { ...turn, inputSeq: 14 },
    });
  },
);

it('continues the latest stopped question even with an earlier paused opening, or sends a new draft', async () => {
  mocks.renderCompanion = true;
  const turn = { sessionId: 'discussion', inputSeq: 7 };
  const view = fourStageStudy(0, {
    role: 'discussion',
    actions: ['chat'],
    canResumeOpening: true,
    roleRun: {
      status: 'cancelled',
      failure: null,
      canRetry: true,
      pausedByLearner: true,
      pausedTurn: turn,
    },
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const avatar = container.querySelector<HTMLElement>('[data-testid="pbl-avatar-composer"]')!;
  expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).toBeNull();
  await act(async () => avatar.querySelector<HTMLButtonElement>('[data-resume-reply]')!.click());
  expect(commands[0]).toMatchObject({ type: 'retry', expectedTurn: turn });
  expect(commands[0]).not.toHaveProperty('resumeOpening');
  const field = avatar.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field,
      'Can we use another example?',
    );
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(avatar.querySelector('[data-resume-reply]')).toBeNull();
  await act(async () =>
    avatar.querySelector<HTMLButtonElement>('[aria-label="pblV3.send"]')!.click(),
  );
  expect(commands[1]).toMatchObject({ type: 'chat', text: 'Can we use another example?' });
  expect(commands[1]).not.toHaveProperty('expectedTurn');
});

it('continues the stopped learner question without retrying an earlier repair', async () => {
  mocks.renderCompanion = true;
  const turn = { sessionId: 'coder', inputSeq: 31 };
  const view = fourStageStudy(2, {
    actions: ['chat', 'evaluate'],
    repairAction: { type: 'retry', evaluationId: 'earlier-test' },
    roleRun: {
      status: 'cancelled',
      failure: null,
      canRetry: true,
      pausedByLearner: true,
      pausedTurn: turn,
    },
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-resume-reply]')!.click());
  expect(commands).toMatchObject([{ type: 'retry', expectedTurn: turn }]);
  expect(commands[0]).not.toHaveProperty('evaluationId');
  const repair = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-companion-recovery"]',
  )!;
  expect(repair.textContent).toBe('pblV3.testResult.retryRepair');
  await act(async () => repair.click());
  expect(commands[1]).toMatchObject({ type: 'retry', evaluationId: 'earlier-test' });
  expect(commands[1]).not.toHaveProperty('expectedTurn');
});

it('reveals the shared question field on pointer rest while leaving a crossed stage action in place', async () => {
  mocks.renderCompanion = true;
  await mount(
    fourStageStudy(1, {
      role: 'planner',
      actions: ['chat', 'next'],
      planApprovalHash: 'a'.repeat(64),
      explainBoard: { whiteboard: null, lastSeq: null },
    }),
  );
  const field = container.querySelector<HTMLElement>('[data-testid="pbl-avatar-composer"]')!;
  const next = container.querySelector<HTMLElement>('[data-testid="pbl-companion-continue"]')!;
  const point = (kind: string, target: HTMLElement, related?: HTMLElement) =>
    target.dispatchEvent(new MouseEvent(kind, { bubbles: true, relatedTarget: related }));
  vi.useFakeTimers();
  try {
    await act(async () => {
      point('pointerover', field);
      for (let move = 0; move < 8; move++) {
        vi.advanceTimersByTime(55);
        point('pointermove', field);
      }
      point('pointerout', field, next);
      vi.advanceTimersByTime(240);
    });
    expect(field.dataset.expanded).toBe('false');
    await act(async () => {
      point('pointerover', field);
      vi.advanceTimersByTime(220);
    });
    expect(field.dataset.expanded).toBe('true');
    expect(next.isConnected).toBe(true);
    await act(async () => {
      point('pointerout', field, next);
    });
    expect(field.dataset.expanded).toBe('false');
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the plan exit visible while a question is being answered, then accepts the displayed plan without waiting for narration', async () => {
  const hash = 'a'.repeat(64);
  const view = fourStageStudy(1, {
    stage: {
      kind: 'produce',
      agent: 'planner',
      writes: 'plan',
      reads: [],
      studentActions: ['chat', 'next'],
      reviewRequired: true,
    },
    role: 'planner',
    planApprovalHash: hash,
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  let acknowledgeChat = () => {};
  await mount(
    view,
    undefined,
    new Promise<void>((resolve) => {
      acknowledgeChat = resolve;
    }),
    'chat',
  );
  await act(async () => mocks.told({ id: 'opening', part: 0, said: 0.1 }));
  expect(exit()?.disabled).toBe(false);
  const input = container.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'How will this work?',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="pblV3.send"]')!.click(),
  );
  expect(exit()?.disabled).toBe(true);
  expect(exit()?.textContent).toContain('pblV3.waitForReply');
  await publish({ ...view, revision: 2, busy: true });
  await act(async () => acknowledgeChat());
  expect(exit()?.disabled).toBe(true);
  expect(bar()?.getAttribute('data-attention')).toBe('false');
  await act(async () => exit()!.click());
  expect(commands.map(({ type }) => type)).toEqual(['chat']);
  await publish({ ...view, revision: 3, busy: false });
  expect(exit()?.disabled).toBe(false);
  expect(exit()?.textContent).not.toContain('pblV3.waitForReply');
  expect(bar()?.getAttribute('data-ready')).toBe('true');
  await act(async () => exit()!.click());
  expect(commands.at(-1)).toMatchObject({ type: 'next', expectedHash: hash });
});

const choice = {
  id: 'light',
  prompt: 'Which light?',
  options: [
    { id: 'a', label: 'Amber' },
    { id: 'b', label: 'Blue' },
  ],
};

it('holds the toolbar retry for a failed exit while a new reply is active', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'evaluate', 'next'] });
  await mount(view, 'PBL_EXIT_BUILD_REQUIRED');
  await act(async () => exit()!.click());
  await publish({ ...view, busy: true });
  const retry = container.querySelector<HTMLButtonElement>('[data-status-action="command"]')!;
  expect(retry.disabled).toBe(true);
  expect(retry.title).toContain('pblV3.waitForReply');
  await act(async () => retry.click());
  expect(commands).toHaveLength(1);
  await publish({ ...view, busy: false });
  expect(retry.disabled).toBe(false);
  await act(async () => retry.click());
  expect(commands[1]).toEqual(commands[0]);
});

it('reveals the exit after the opening and keeps it visible during later questions in every layout', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    role: 'discussion',
    decisions: [choice],
    actions: ['chat', 'decide', 'next'],
    explainBoard: { whiteboard: null, lastSeq: null },
    busy: true,
    canSubmitDecisionDuringReply: true,
  });
  view.state.collected.first.decisions = [{ id: 'light', chosen: 'a', revision: 1 }];
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  const assertWaiting = (action: HTMLButtonElement | null) => {
    expect(action?.disabled).toBe(true);
    expect(action?.textContent).toContain('pblV3.waitForReply');
    expect(document.getElementById(action!.getAttribute('aria-describedby')!)?.textContent).toBe(
      'pblV3.waitForReply',
    );
    action!.click();
  };
  const opening = structuredClone(view);
  opening.actions = ['decide'];
  opening.state.collected.first.openedStages = [];
  await mount(opening);
  expect(button('pbl-companion-continue')).toBeNull();
  await publish({
    ...opening,
    revision: 2,
    actions: ['chat', 'decide'],
    busy: false,
    canResumeOpening: true,
    roleRun: { status: 'cancelled', failure: null, canRetry: true },
  });
  expect(button('pbl-companion-continue')).toBeNull();
  expect(button('pbl-companion-recovery')?.textContent).toContain('pblV3.resumeOpening');
  await act(async () => button('pbl-companion-recovery')!.click());
  expect(commands).toMatchObject([{ type: 'begin', resumeOpening: true }]);
  expect(button('pbl-companion-avatar')?.getAttribute('aria-expanded')).toBe('false');
  await publish({ ...view, busy: false, revision: 3 });
  expect(button('pbl-companion-continue')?.disabled).toBe(false);
  await publish({ ...view, revision: 4 });
  assertWaiting(button('pbl-companion-continue'));
  await act(async () => button('pbl-companion-avatar')!.click());
  assertWaiting(exit());
  await act(async () => button('pbl-assistant-dock')!.click());
  assertWaiting(exit());
  expect(commands).toHaveLength(1);
  await publish({
    ...view,
    revision: 5,
    busy: false,
    roleRun: { status: 'cancelled', canRetry: true, failure: null },
  });
  expect(exit()?.disabled).toBe(false);
  expect(container.querySelector('[data-testid="pbl-decision-response"]')).toBeNull();
  await act(async () => exit()!.click());
  expect(commands).toMatchObject([{ type: 'begin' }, { type: 'next' }]);
});

it.each(['idle', 'opening', 'follow-up'] as const)(
  'submits the selected decision independently of the current teaching turn (%s)',
  async (turn) => {
    const replying = turn !== 'idle';
    const view = fourStageStudy(0, {
      stage: {
        kind: 'dialogue',
        agent: 'discussion',
        collects: 'decisions',
        reads: [],
        studentActions: ['chat', 'decide', 'next'],
      },
      role: 'discussion',
      actions: ['chat', 'decide'],
      busy: replying,
      canSubmitDecisionDuringReply: replying,
      decisions: [choice],
    });
    if (turn === 'opening') view.state.collected.first.openedStages = [];
    await mount(view);
    const disclosure = container.querySelector<HTMLButtonElement>(
      '[data-pbl-tour="task-trigger"]',
    )!;
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="pbl-decision-response"]')).toBeNull();
    await act(async () => disclosure.click());
    const form = () =>
      container.querySelector('.pbl-task-drawer [data-testid="pbl-decision-response"]')!;
    const submit = () =>
      [...form().querySelectorAll('button')].find((b) => b.textContent === 'pblV3.submitDecision')!;
    expect(submit().disabled).toBe(true);
    expect(container.querySelector('textarea')).not.toBeNull();
    await act(async () => form().querySelector('button')!.click());
    await act(async () => disclosure.click());
    await publish({ ...view, revision: view.revision + 1 });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    await act(async () => disclosure.click());
    expect(form().querySelector('button[aria-pressed="true"]')).not.toBeNull();
    expect(commands).toEqual([]);
    expect(submit().disabled).toBe(false);
    expect(exit()).toBeNull();
    await act(async () => submit().click());
    expect(commands).toEqual([
      expect.objectContaining({ type: 'decide', decisionId: 'light', chosen: 'a' }),
    ]);
    view.state.collected.first.decisions = [{ id: 'light', chosen: 'a', revision: 2 }];
    await publish({ ...view, revision: 2, actions: ['chat', 'decide', 'next'] });
    expect(exit()?.disabled).toBe(replying);
    if (replying) {
      expect(exit()?.textContent).toContain('pblV3.waitForReply');
      await publish({ ...view, revision: 3, busy: false, actions: ['chat', 'decide', 'next'] });
    }
    expect(exit()?.disabled).toBe(false);
  },
);

it.each([
  'delivered',
  'decision updated elsewhere',
  'different study',
  'second conflict',
  'receipt lost',
] as const)('only retries the submitted decision across opening delivery (%s)', async (outcome) => {
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    actions: ['chat', 'decide', 'next'],
    role: 'discussion',
    busy: true,
    canSubmitDecisionDuringReply: true,
    decisions: [choice],
  });
  const original = view.state.collected.first;
  original.openedStages = [];
  original.decisions = [{ id: 'light', chosen: 'a', revision: 0 }];
  await mount(view);
  const after = structuredClone(view);
  after.revision++;
  after.busy = false;
  after.state.collected.first.openedStages = [0];
  if (outcome === 'decision updated elsewhere') after.state.collected.first.decisions[0].revision++;
  if (outcome === 'different study') after.id = 'different-study';
  const received: Array<{ id: string; type: string; chosen: string; revision: number }> = [];
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return new Response(JSON.stringify(after));
    received.push(JSON.parse(String(init.body)).command);
    if (received.length === 1 || outcome === 'second conflict') {
      return new Response(
        JSON.stringify({ error: { code: 'SANDBOX_CONFLICT', reason: 'PROGRESS_CHANGED' } }),
        { status: 409 },
      );
    }
    if (received.length === 2 && outcome === 'receipt lost')
      throw new TypeError('Connection closed');
    return new Response(JSON.stringify({ view: after }));
  });
  const toggle = container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!;
  await act(async () => toggle.click());
  const form = container.querySelector('[data-testid="pbl-decision-response"]')!;
  await act(async () =>
    form.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')[1].click(),
  );
  await act(async () =>
    [...form.querySelectorAll('button')].find((b) => b.textContent === 'pblV3.resubmit')!.click(),
  );
  if (outcome === 'decision updated elsewhere' || outcome === 'different study') {
    expect(received).toHaveLength(1);
    return;
  }
  expect(received).toHaveLength(2);
  expect(received[0]).toMatchObject({ type: 'decide', chosen: 'b', revision: view.revision });
  expect(received[1]).toEqual({ ...received[0], revision: after.revision });
  if (outcome === 'receipt lost') {
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'pblV3.statusDetails.retrySubmission')!
        .click(),
    );
    expect(received[2]).toEqual(received[1]);
  }
});

it('summarizes pending, partially submitted, and finished decisions on the closed task trigger', async () => {
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    role: 'discussion',
    decisions: [choice, { ...choice, id: 'order' }],
    actions: ['chat', 'decide'],
  });
  const status = () =>
    container.querySelector('[data-pbl-tour="task-trigger"] [data-testid="pbl-drawer-status"]');
  view.state.collected.first.openedStages = [];
  await mount(view);
  expect(status()).toBeNull();
  view.state.collected.first.openedStages = [0];
  await publish({ ...view, revision: 2 });
  expect(status()?.textContent).toBe('pblV3.journey.decisionForm');
  view.state.collected.first.decisions = [{ id: 'order', chosen: 'a', revision: 3 }];
  await publish({ ...view, revision: 3 });
  expect(status()?.textContent).toBe('pblV3.taskStatus.decisionProgress');
  view.state.collected.first.decisions.push({ id: 'light', chosen: 'b', revision: 4 });
  await publish({ ...view, revision: 4, actions: ['chat', 'decide', 'next'] });
  expect(status()?.textContent).toBe('pblV3.taskStatus.decisionsDone');
  expect(status()?.querySelector('svg.lucide-check')).toBeTruthy();
  expect(
    container.querySelector('[data-pbl-tour="task-trigger"]')?.getAttribute('aria-expanded'),
  ).toBe('false');
});

it('keeps an already submitted decision editable and blocks advancing past an unsubmitted change', async () => {
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    role: 'discussion',
    actions: ['chat', 'decide', 'next'],
    decisions: [choice],
  });
  view.state.collected.first.decisions = [{ id: 'light', chosen: 'a', revision: 1 }];
  await mount(view);
  expect(exit()?.disabled).toBe(false);
  const toggle = container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!;
  await act(async () => toggle.click());
  const options = container.querySelectorAll<HTMLButtonElement>(
    '[data-testid="pbl-decision-response"] button[aria-pressed]',
  );
  await act(async () => options[1].click());
  expect(exit()?.disabled).toBe(true);
  expect(commands).toEqual([]);
  await act(async () => options[0].click());
  expect(exit()?.disabled).toBe(false);
});

it.each([false, true])(
  'holds testing and any earned recap exit while the coder replies (passed=%s)',
  async (passed) => {
    const view = fourStageStudy(2, {
      actions: passed ? ['chat', 'next'] : ['chat', 'evaluate'],
      ...(passed ? { testedVersion: 'current' as const } : {}),
    });
    await mount(view);
    expect(container.querySelector('[data-testid="pbl-test-details"]')).toBeNull();
    const drawer = await openTaskDrawer();
    const run = drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')!;
    expect(drawer.querySelector('[data-testid="pbl-test-details"]')).not.toBeNull();
    expect(drawer.querySelector('[data-testid="pbl-test-summary"]')).toBeNull();
    expect(run.disabled).toBe(passed);
    if (passed) expect(run.textContent).toContain('pblV3.testResult.sameVersion');
    await publish({ ...view, revision: 2, busy: true });
    expect(run.disabled).toBe(true);
    expect(container.textContent).toContain('pblV3.waitForReply');
    if (passed) expect(exit()?.disabled).toBe(true);
    else expect(exit()).toBeNull();
    await act(async () => {
      run.click();
      exit()?.click();
    });
    expect(commands).toEqual([]);
    await publish({ ...view, revision: 3, busy: false });
    if (passed) expect(exit()?.disabled).toBe(false);
    expect(run.disabled).toBe(passed);
    if (passed) {
      await publish({
        ...view,
        revision: 4,
        actions: ['chat', 'evaluate'],
        testedVersion: 'changed',
      });
      expect(run.disabled).toBe(false);
      expect(run.textContent).toContain('pblV3.testResult.retest');
      expect(exit()).toBeNull();
    }
    await act(async () => run.click());
    expect(commands).toEqual([expect.objectContaining({ type: 'evaluate' })]);
  },
);

it.each(['passed', 'failed'] as const)(
  'shows a recorded %s test during narration when the saved version cannot yet be checked',
  async (status) => {
    mocks.renderCompanion = true;
    mocks.narrationPlaying = true;
    const result = {
      id: 'one-run',
      status,
      publicDiagnostics: {
        caseResults: [
          { id: 'a', label: 'first check', passed: true },
          { id: 'b', label: 'second check', passed: status === 'passed', reason: 'output' },
        ],
      },
    } as NonNullable<LearningView['state']['collected'][string]['tests']>;
    const view = fourStageStudy(2, {
      actions: ['chat', 'edit'],
      testedVersion: 'unavailable',
      lastTestResult: result,
    });
    await mount(view);
    const drawer = await openTaskDrawer();
    const details = drawer.querySelector<HTMLElement>('[data-testid="pbl-test-details"]')!;
    expect(details.dataset.state).toBe(status);
    expect(details.textContent).toContain('pblV3.testResult.lastRun');
    expect(details.textContent).toContain(status === 'passed' ? '2/2 passed' : '1/2 passed');
    expect(details.textContent).toContain('second check');
    expect(details.textContent).toContain('pblV3.testResult.hints.versionUnavailable');
    expect(exit()).toBeNull();
    expect(drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')!.disabled).toBe(
      true,
    );
    view.state.collected.first!.tests = result;
    await publish({ ...view, testedVersion: 'current', lastTestResult: undefined });
    expect(details.textContent).not.toContain('pblV3.testResult.lastRun');
    expect(details.textContent).toContain(status === 'passed' ? '2/2 passed' : '1/2 passed');
    expect(commands).toEqual([]);
  },
);

it('keeps a file draft on the saved verdict until a different saved version is confirmed', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'edit', 'next'], testedVersion: 'current' });
  await mount(view);
  const drawer = await openTaskDrawer();
  const run = drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')!;
  await act(async () => mocks.dirty(true));
  expect(run.disabled).toBe(true);
  expect(exit()?.disabled).toBe(true);
  expect(run.textContent).toContain('pblV3.testResult.saveFirst');
  await act(async () => run.click());
  await act(async () => mocks.dirty(false));
  expect(run.disabled).toBe(true);
  expect(exit()?.disabled).toBe(false);
  expect(run.textContent).toContain('pblV3.testResult.sameVersion');
  await publish({
    ...view,
    revision: 2,
    testedVersion: 'changed',
    actions: ['chat', 'edit', 'evaluate'],
  });
  expect(run.disabled).toBe(false);
  expect(exit()).toBeNull();
  expect(commands).toEqual([]);
});

it.each(['repair', 'retry'] as const)(
  'requests %s for the failed test without running it again',
  async (type) => {
    const evaluationId = 'failed';
    const view = fourStageStudy(2, {
      actions: ['edit', 'chat'],
      testedVersion: 'current',
      repairAction: { type, evaluationId },
    });
    view.state.collected.first.tests = {
      id: evaluationId,
      status: 'failed',
      evaluator: 'sandbox-command',
      milestoneId: 'first',
      stageIndex: 2,
      revision: { id: 'files', provider: 'sandbox', createdAt: '' },
      decisionRecordIds: [],
      startedAt: '',
      completedAt: '',
    };
    await mount(view);
    const drawer = await openTaskDrawer();
    const repair = drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-test-repair"]')!;
    expect(repair.textContent).toContain(
      type === 'repair' ? 'pblV3.testResult.requestRepair' : 'pblV3.testResult.retryRepair',
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')?.disabled,
    ).toBe(true);
    await act(async () => repair.click());
    expect(commands).toEqual([expect.objectContaining({ type, evaluationId })]);
  },
);

it.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
])(
  'allows quiz drafting during a reply and submission once the reply ends regardless of the preview (ready=%s, replying=%s)',
  async (ready, replying) => {
    const view = fourStageStudy(3, {
      stage: {
        kind: 'mentor_say',
        agent: 'mentor',
        skill: 'recap',
        say: 'Review',
        reads: [],
        studentActions: ['chat', 'quiz'],
      },
      role: 'mentor',
      actions: ['chat', 'quiz'],
      environment: ready ? { ready: true, state: 'running' } : null,
      busy: replying,
      questions: [{ q: 'What did you choose?', options: ['Amber', 'Blue'] }],
    });
    await mount(view);
    expect(exit()).toBeNull();
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.querySelector('input[type=radio]')).toBeNull();
    const drawer = await openTaskDrawer();
    const submit = [...drawer.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('pblV3.submitQuiz'),
    )!;
    expect(submit.disabled).toBe(true);
    await act(async () => container.querySelector<HTMLInputElement>('input[type=radio]')!.click());
    if (replying) {
      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toContain('pblV3.waitForReply');
      await act(async () => submit.click());
      expect(commands).toEqual([]);
      await publish({ ...view, revision: 2, busy: false });
    }
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(commands).toEqual([expect.objectContaining({ type: 'quiz', answers: [0] })]);
  },
);

it('shows the read-only repair hint only while the coder handles the failed test', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'edit', 'evaluate'], busy: true });
  view.state.collected.first.tests = {
    id: 'test-1',
    status: 'failed',
    evaluator: 'sandbox-command',
    milestoneId: 'first',
    stageIndex: 2,
    revision: { id: 'v1', provider: 'sandbox', createdAt: '2026-11-29' },
    decisionRecordIds: [],
    startedAt: '2026-11-29',
    completedAt: '2026-11-29',
  };
  await mount({ ...view, repairingTest: true });
  const drawer = await openTaskDrawer();
  const details = () => drawer.querySelector('[data-testid="pbl-test-details"]')?.textContent;
  expect(details()).toContain('pblV3.testResult.hints.repairing');
  const revised = structuredClone(view);
  revised.state.collected.first.tests = null;
  await publish({ ...revised, repairingTest: true, revision: 2 });
  expect(drawer.isConnected).toBe(true);
  expect(details()).toContain('pblV3.testResult.repairing');
  expect(details()).toContain('pblV3.testResult.hints.repairing');
  await publish({ ...revised, busy: false, revision: 3 });
  expect(
    container.querySelector('[data-testid="pbl-test-details"]')?.getAttribute('data-state'),
  ).toBe('idle');
  // An ordinary follow-up still locks the editor and has its own run status.
  await publish({ ...view, revision: 4 });
  expect(details()).toContain('pblV3.testResult.hints.failed');
  expect(details()).not.toContain('pblV3.testResult.hints.repairing');
});

it('shows the previous quiz feedback until an edited four-stage answer is resubmitted', async () => {
  const view = fourStageStudy(3, {
    stage: {
      kind: 'mentor_say',
      agent: 'mentor',
      say: 'Review',
      reads: [],
      studentActions: ['chat', 'quiz'],
    },
    role: 'mentor',
    actions: ['chat', 'quiz'],
    questions: [
      {
        q: 'Which item comes first?',
        options: ['Old', 'New'],
        feedback: { passed: false, selectedAnswer: 0 },
      },
    ],
  });
  view.state.collected.first.quiz = {
    id: 'attempt',
    attempt: 1,
    passed: false,
    score: 0,
    total: 1,
    wrong: [0],
    answers: [0],
  };
  await mount(view);
  expect(container.querySelector('[data-testid="pbl-drawer-status"]')?.textContent).toBe(
    'pblV3.taskStatus.quizRevise',
  );
  const drawer = await openTaskDrawer();
  const form = drawer.querySelector<HTMLElement>('.pbl-task-scroll')!;
  const options = form.querySelectorAll<HTMLInputElement>('input[type=radio]');
  const submit = form.querySelector('button')!;
  expect(form.hidden).toBe(false);
  expect(options[0].checked).toBe(true);
  expect(submit.disabled).toBe(true);
  expect(submit.textContent).toContain('pblV3.submitted');
  await act(async () => options[1].click());
  expect(form.textContent).toContain('pblV3.quizChanged');
  expect(form.textContent).toContain('pblV3.quizIncorrect');
  expect(submit.disabled).toBe(false);
  expect(submit.textContent).toContain('pblV3.resubmit');
  await act(async () => options[0].click());
  expect(submit.disabled).toBe(true);
  expect(form.textContent).not.toContain('pblV3.quizChanged');
  expect(commands).toEqual([]);
  await act(async () => options[1].click());
  await act(async () => submit.click());
  expect(commands).toMatchObject([{ type: 'quiz', answers: [1] }]);
});

it('offers an adapted, completed recap quiz for review only inside the task drawer', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(3, {
    explainBoard: { whiteboard: null, lastSeq: null },
    stage: {
      kind: 'mentor_say',
      agent: 'mentor',
      say: 'Review',
      reads: [],
      // Retained from the original seven-stage recap after adapting the study.
      studentActions: ['chat', 'next'],
    },
    role: 'mentor',
    actions: [],
    questions: [{ q: 'Which item comes first?', options: ['Old', 'New'] }],
  });
  view.state.status = 'completed';
  await mount(view);
  const face = container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!;
  expect(face.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('[data-testid="pbl-companion-task"]')).toBeNull();
  await act(async () => face.click());
  expect(container.querySelector('[data-testid="pbl-drawer-status"]')).toBeNull();
  view.state.collected.first.quiz = {
    id: 'completed-quiz',
    attempt: 1,
    passed: true,
    score: 1,
    total: 1,
    wrong: [],
    answers: [1],
  };
  await publish({ ...view, revision: 2 });
  expect(container.querySelector('[data-testid="pbl-drawer-status"]')?.textContent).toBe(
    'pblV3.taskStatus.quizDone',
  );
  const drawer = await openTaskDrawer();
  const choices = drawer.querySelectorAll<HTMLInputElement>('input[type=radio]');
  expect(choices).toHaveLength(2);
  expect([...choices].every((choice) => choice.disabled)).toBe(true);
  expect(commands).toEqual([]);
});

it('never presents an unsubmitted draft as a recorded choice in a read-only quiz', async () => {
  const view = fourStageStudy(3, {
    stage: {
      kind: 'mentor_say',
      agent: 'mentor',
      say: 'Review',
      reads: [],
      studentActions: ['chat', 'quiz'],
    },
    role: 'mentor',
    actions: ['chat', 'quiz'],
    questions: [{ q: 'Which item comes first?', options: ['Old', 'New'] }],
  });
  await mount(view);
  const drawer = await openTaskDrawer();
  const radios = () => [...drawer.querySelectorAll<HTMLInputElement>('input[type=radio]')];
  await act(async () => radios()[1].click());
  expect(radios()[1].checked).toBe(true);
  // The read-only view has questions but no retained grading receipt.
  await publish({
    ...view,
    revision: 2,
    actions: [],
    state: { ...view.state, status: 'completed' },
  });
  expect(radios().map((radio) => [radio.checked, radio.disabled])).toEqual([
    [false, true],
    [false, true],
  ]);
  expect(drawer.querySelector('.pbl-task-scroll button')).toBeNull();
  expect(commands).toEqual([]);
});

it.each(['opening', 'repair', 'environment', 'reconnecting', 'dirty'] as const)(
  'keeps %s as a barrier to advancing even with a delivered artifact',
  async (barrier) => {
    if (barrier === 'reconnecting') mocks.stream = 'retrying';
    await mount(
      fourStageStudy(2, {
        busy: ['opening', 'repair'].includes(barrier),
        environment: barrier === 'environment' ? null : { ready: true, state: 'running' },
      }),
    );
    if (barrier === 'dirty') await act(async () => mocks.dirty(true));
    expect(exit()?.disabled).toBe(true);
    await act(async () => exit()!.click());
    expect(commands.map(({ type }) => type)).toEqual(barrier === 'environment' ? ['prepare'] : []);
  },
);

it('lets the learner stop an opening without first needing an available chat action', async () => {
  await mount(
    fourStageStudy(1, {
      busy: true,
      roleRun: { status: 'running', failure: null, canRetry: false },
      activeTeachingTurn: { sessionId: 'planner-session', inputSeq: 7 },
      actions: [],
    }),
  );
  const stop = container.querySelector<HTMLButtonElement>('[data-stop]')!;
  expect(stop?.disabled).toBe(false);
  await act(async () => stop.click());
  expect(commands).toMatchObject([
    { type: 'cancel', expectedTurn: { sessionId: 'planner-session', inputSeq: 7 } },
  ]);
});

it('offers both a question and an explicit continuation of the interrupted opening', async () => {
  const view = fourStageStudy(1, {
    actions: ['chat'],
    canResumeOpening: true,
    roleRun: { status: 'cancelled', failure: null, canRetry: true },
  });
  view.state.collected.first.openedStages = [];
  await mount(view);
  const input = container.querySelector('textarea')!;
  expect(input).not.toBeNull();
  expect(exit()).toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'Why store the list this way?',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const send = container.querySelector<HTMLButtonElement>('button[aria-label="pblV3.send"]')!;
  expect(send?.disabled).toBe(false);
  await act(async () => send.click());
  expect(commands).toMatchObject([{ type: 'chat', text: 'Why store the list this way?' }]);
  const resume = [...container.querySelectorAll('button')].find(
    (b) => b.textContent === 'pblV3.resumeOpening',
  );
  expect(resume?.disabled).toBe(false);
  await act(async () => resume!.click());
  expect(commands).toMatchObject([{ type: 'chat' }, { type: 'begin', resumeOpening: true }]);
});

it.each([
  [0, false, 'advance.plan'],
  [1, false, 'advance.implementAndTest'],
  [2, false, 'advance.recapAndQuiz'],
  [3, true, 'enterMilestone'],
  [3, false, 'finishProject'],
] as const)(
  'keeps the step %i exit outside the avatar status toolbar, milestone handoff=%s',
  async (index, anotherMilestone, label) => {
    mocks.renderCompanion = true;
    const view = fourStageStudy(index, {
      actions: ['next'],
      explainBoard: { whiteboard: null, lastSeq: null },
    });
    if (anotherMilestone) {
      view.milestones!.push({ ...view.milestones![0]!, id: 'second' });
    }
    await mount(view);
    const next = container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion-continue"]',
    )!;
    expect(next.getAttribute('aria-label')).toBe('pblV3.journey.' + label);
    expect(next.querySelector('.pbl-stage-resting-label')?.textContent).toBe('pblV3.next');
    expect(next.querySelector('.pbl-stage-full-label')?.textContent).toBe(next.ariaLabel);
    expect(next.closest('.pbl-avatar-footer')).toBeTruthy();
    expect(next.closest('[data-pbl-tour="companion-handle"]')).toBeNull();
    expect(container.querySelector('[data-face-footer="true"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pbl-avatar-composer"]')).toBeNull();
    await act(async () => next.click());
    expect(commands.map((c) => c.type)).toEqual(['next']);
    expect(
      container
        .querySelector('[data-testid="pbl-companion-avatar"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    await publish({ ...view, revision: 2, actions: [] });
    expect(container.querySelector('[data-face-footer="false"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pbl-companion-continue"]')).toBeNull();
  },
);

it.each(['retried input', 'next input', 'next stage'] as const)(
  'keeps narrating the %s when an earlier retry acknowledgement arrives after the stream',
  async (scope) => {
    mocks.renderCompanion = true;
    mocks.useRealNarration = true;
    const view = fourStageStudy(1, {
      explainBoard: { whiteboard: null, lastSeq: null },
      role: 'planner',
      roleRun: { status: 'failed', failure: null, canRetry: true },
      conversation: [
        {
          id: 'failed',
          speaker: 'planner',
          inputId: 7,
          status: 'failed',
          currentStage: true,
          parts: [],
        },
      ],
    });
    let accept!: () => void;
    await mount(view, undefined, new Promise<void>((resolve) => (accept = resolve)), 'retry');
    const retry = container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion-recovery"]',
    )!;
    await act(async () => retry.click());
    expect(commands).toMatchObject([{ type: 'retry' }]);
    vi.useFakeTimers();
    try {
      await publish({
        ...(scope === 'next stage'
          ? fourStageStudy(2, { id: view.id, explainBoard: view.explainBoard, role: 'coder' })
          : view),
        revision: 2,
        busy: true,
        roleRun: { status: 'running', failure: null, canRetry: false },
        conversation: [
          {
            id: 'new-attempt',
            speaker: scope === 'next stage' ? 'coder' : 'planner',
            status: 'running',
            currentStage: true,
            inputId: scope === 'next input' ? 8 : 7,
            parts: [{ kind: 'text', id: 'explanation', text: 'Review the outline.' }],
          },
        ],
      });
      await act(async () => vi.advanceTimersByTime(250));
      expect(mocks.speak).toHaveBeenCalledTimes(1);
      await act(async () => accept());
      await act(async () => vi.advanceTimersByTime(250));
      expect(mocks.speak).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

// Start at an empty failed opening. Drive the HTTP receipt independently from the stream.
async function requestTeachingRetry(firstResponse: 'received' | 'lost' | 'refused') {
  mocks.renderCompanion = true;
  mocks.useRealNarration = true;
  const view = fourStageStudy(1, {
    role: 'planner',
    explainBoard: { whiteboard: null, lastSeq: null },
    roleRun: { status: 'failed', failure: null, canRetry: true },
  });
  await mount(view);
  let snapshot = view;
  const first = Promise.withResolvers<void>();
  const repeated = Promise.withResolvers<void>();
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return Response.json(snapshot);
    const body = JSON.parse(String(init.body));
    if (body.action === 'open') return Response.json(snapshot);
    commands.push(body.command);
    if (commands.length === 1) {
      await first.promise;
      if (firstResponse === 'lost') throw new TypeError('Connection lost after commit');
      if (firstResponse === 'refused')
        return Response.json(
          { error: { code: 'SANDBOX_CONFLICT', reason: 'PROGRESS_CHANGED' } },
          { status: 409 },
        );
    } else if (body.command.id === commands[0].id) {
      await repeated.promise;
    }
    return Response.json({ view: snapshot });
  });
  const commandButton = () =>
    container.querySelector<HTMLButtonElement>('[data-status-action="command"]');
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-recovery"]')!.click(),
  );
  expect(commands).toMatchObject([{ type: 'retry' }]);
  const reply = {
    id: 'pbl-role-planning:turn-25',
    speaker: 'planner' as const,
    inputId: 7,
    currentStage: true as const,
    status: 'succeeded' as const,
    retryCommandId: commands[0].id,
    parts: [{ kind: 'text' as const, id: 'outline', text: 'Review the outline.' }],
  };
  const completed: LearningView = {
    ...view,
    revision: 2,
    roleRun: { status: 'succeeded', failure: null, canRetry: false },
    conversation: [reply],
  };
  const running: LearningView = {
    ...completed,
    busy: true,
    roleRun: { status: 'running', failure: null, canRetry: false },
    activeTeachingTurn: { sessionId: 'pbl-role-planning', inputSeq: 24 },
    conversation: [{ ...reply, status: 'running' }],
  };
  const show = (next: LearningView) => {
    snapshot = next;
    return publish(next);
  };
  return {
    completed,
    running,
    show,
    commandButton,
    release: () => act(async () => first.resolve()),
    recoverReceipt: () => act(async () => repeated.resolve()),
  };
}

it.each([
  'confirmed before completion',
  'confirmed after completion',
  'lost after live speech',
  'lost after completion',
] as const)(
  'voices the retried reply exactly once through the workspace command receipt (%s)',
  async (order) => {
    const lost = order.startsWith('lost');
    const trial = await requestTeachingRetry(lost ? 'lost' : 'received');
    vi.useFakeTimers();
    const advance = () => act(async () => vi.advanceTimersByTime(350));
    try {
      const heardLive = order === 'lost after live speech';
      if (heardLive) {
        await trial.show(trial.running);
        await advance();
        expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Review the outline.']);
      }
      if (order === 'confirmed before completion') await trial.release();
      await trial.show(trial.completed);
      await advance();
      if (order !== 'confirmed before completion') {
        expect(mocks.speak).toHaveBeenCalledTimes(heardLive ? 1 : 0);
        await trial.release();
        await advance();
      }
      if (lost) {
        expect(mocks.speak).toHaveBeenCalledTimes(heardLive ? 1 : 0);
        expect(trial.commandButton()?.disabled).toBe(false);
        await act(async () => trial.commandButton()!.click());
        expect(commands).toEqual([commands[0], commands[0]]);
        await advance();
        expect(mocks.speak).toHaveBeenCalledTimes(heardLive ? 1 : 0);
        await trial.recoverReceipt();
        await advance();
      }
      expect(trial.commandButton()).toBeNull();
      expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Review the outline.']);
      await trial.show({ ...trial.completed, revision: 3 });
      await advance();
      expect(mocks.speak).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(['another input', 'next stage', 'reload'] as const)(
  'keeps an unheard reply at rest after a lost receipt and %s',
  async (change) => {
    const trial = await requestTeachingRetry('lost');
    vi.useFakeTimers();
    try {
      await trial.show(trial.completed);
      await trial.release();
      expect(trial.commandButton()?.disabled).toBe(false);
      if (change === 'reload') {
        await act(async () => root!.render(null));
        await act(async () => root!.render(createElement(PBLV3Workspace, { sceneId: 'scene' })));
        expect(trial.commandButton()).toBeNull();
        expect(commands).toHaveLength(1);
      } else {
        const next: LearningView =
          change === 'another input'
            ? {
                ...trial.completed,
                revision: 3,
                conversation: [
                  ...trial.completed.conversation!,
                  {
                    id: 'pbl-role-planning:user-32',
                    inputId: 32,
                    speaker: 'user',
                    currentStage: true,
                    parts: [{ kind: 'text', id: 'question', text: 'What comes next?' }],
                  },
                ],
              }
            : fourStageStudy(2, {
                id: trial.completed.id,
                revision: 3,
                role: 'coder',
                explainBoard: trial.completed.explainBoard,
                conversation: [],
              });
        await trial.show(next);
        const retained = trial.commandButton();
        if (retained && !retained.disabled) {
          await act(async () => retained.click());
          expect(commands).toEqual([commands[0], commands[0]]);
          await trial.recoverReceipt();
        }
        // Even if the old transcript becomes current again, its recovered receipt has expired.
        await trial.show({ ...trial.completed, revision: 4 });
      }
      await act(async () => vi.advanceTimersByTime(750));
      expect(mocks.speak).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('stops the live reply after a lost receipt and clears the old command retry', async () => {
  const trial = await requestTeachingRetry('lost');
  vi.useFakeTimers();
  try {
    await trial.show(trial.running);
    await act(async () => vi.advanceTimersByTime(350));
    await trial.release();
    expect(mocks.speak).toHaveBeenCalledOnce();
    const stop = container.querySelector<HTMLButtonElement>('[data-stop]')!;
    expect(stop.disabled).toBe(false);
    await act(async () => stop.click());
    expect(commands).toMatchObject([
      { type: 'retry' },
      { type: 'cancel', expectedTurn: trial.running.activeTeachingTurn },
    ]);
    expect(trial.commandButton()).toBeNull();
    await trial.show({ ...trial.completed, revision: 3 });
    await act(async () => vi.advanceTimersByTime(750));
    expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Review the outline.']);
  } finally {
    vi.useRealTimers();
  }
});

it('discards the refused command at a progress conflict and offers a fresh teaching retry', async () => {
  const trial = await requestTeachingRetry('refused');
  await trial.release();
  expect(trial.commandButton()).toBeNull();
  const fresh = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-companion-recovery"]',
  )!;
  expect(fresh.disabled).toBe(false);
  await act(async () => fresh.click());
  expect(commands.map(({ type }) => type)).toEqual(['retry', 'retry']);
  expect(commands[1].id).not.toBe(commands[0].id);
  vi.useFakeTimers();
  try {
    // The new request must not authorize a snapshot tagged with the refused request.
    await trial.show(trial.completed);
    await act(async () => vi.advanceTimersByTime(750));
    expect(mocks.speak).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

const openingRetrySnapshots = [
  'running',
  'running then done',
  'finished before ACK',
  'finished after ACK',
  'already started',
] as const;
it.each(openingRetrySnapshots)(
  'respects the result of continuing a stopped opening (%s)',
  async (arrival) => {
    mocks.renderCompanion = true;
    mocks.useRealNarration = true;
    const view = fourStageStudy(1, {
      explainBoard: { whiteboard: null, lastSeq: null },
      role: 'planner',
      busy: true,
      actions: ['chat'],
      roleRun: { status: 'running', failure: null, canRetry: false },
      activeTeachingTurn: { sessionId: 'planner-session', inputSeq: 7 },
      conversation: [
        {
          id: 'opening',
          inputId: 7,
          currentStage: true,
          speaker: 'planner',
          status: 'running',
          parts: [{ id: 'before', kind: 'text', text: 'Start here.' }],
        },
      ],
    });
    let accept!: () => void;
    await mount(
      view,
      undefined,
      new Promise<void>((resolve) => (accept = resolve)),
      'begin',
      arrival === 'already started' ? { alreadyStarted: true } : undefined,
    );
    await act(async () => container.querySelector<HTMLButtonElement>('[data-stop]')!.click());
    await publish({
      ...view,
      revision: 2,
      busy: false,
      canResumeOpening: true,
      roleRun: { status: 'cancelled', failure: null, canRetry: true },
      conversation: [{ ...view.conversation![0], status: 'cancelled' }],
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-recovery"]')!.click(),
    );
    expect(commands).toMatchObject([{ type: 'cancel' }, { type: 'begin', resumeOpening: true }]);
    mocks.speak.mockClear();
    vi.useFakeTimers();
    try {
      const continued = {
        ...view.conversation![0],
        id: 'continued',
        retryCommandId: commands.at(-1)!.id,
        parts: [{ id: 'after', kind: 'text' as const, text: 'Continue here.' }],
      };
      const completed = { ...continued, status: 'succeeded' as const };
      if (arrival === 'already started') {
        // The host did not enqueue this command. Its receipt cannot release a different reply.
        await publish({
          ...view,
          revision: 3,
          conversation: [{ ...continued, retryCommandId: undefined }],
        });
        await act(async () => accept());
        await act(async () => vi.advanceTimersByTime(250));
        expect(mocks.speak).not.toHaveBeenCalled();
        return;
      }
      if (arrival === 'finished after ACK') await act(async () => accept());
      if (arrival === 'running' || arrival === 'running then done')
        await publish({ ...view, revision: 3, conversation: [continued] });
      if (arrival !== 'running')
        await publish({ ...view, revision: 4, busy: false, conversation: [completed] });
      if (arrival !== 'finished after ACK') {
        await act(async () => vi.advanceTimersByTime(250));
        expect(mocks.speak).not.toHaveBeenCalled();
        await act(async () => accept());
      }
      await act(async () => vi.advanceTimersByTime(250));
      expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Continue here.']);
      expect(mocks.narrationPlaying).toBe(true);
      mocks.voiceEnded = true;
      await publish({
        ...view,
        revision: 5,
        busy: false,
        conversation: [{ ...continued, status: 'succeeded' }],
      });
      await act(async () => vi.advanceTimersByTime(4000));
      expect(mocks.narrationPlaying).toBe(false);
      expect(mocks.speak).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('runs and retests from the avatar during narration, and offers recap after the recorded pass', async () => {
  mocks.renderCompanion = true;
  mocks.narrationPlaying = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    busy: true,
    actions: ['edit'],
  });
  await mount(view);
  const compact = () => container.querySelector('[data-testid="pbl-companion"]');
  const action = (id: string) =>
    compact()?.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  expect(compact()).toBeTruthy();
  expect(action('pbl-companion-task')).toBeFalsy();
  expect(action('pbl-run-tests')).toBeFalsy();
  await publish({ ...view, revision: 2, busy: false, actions: ['edit', 'chat', 'evaluate'] });
  expect(action('pbl-run-tests')?.getAttribute('aria-label')).toBe('pblV3.runTests');
  expect(action('pbl-run-tests')!.closest('[data-pbl-tour="companion-handle"]')).toBeTruthy();
  await act(async () => action('pbl-run-tests')!.click());
  expect(commands).toEqual([expect.objectContaining({ type: 'evaluate' })]);
  expect(compact()).toBeTruthy();

  await publish({
    ...view,
    revision: 3,
    busy: false,
    testedVersion: 'current',
    actions: ['edit', 'chat', 'next'],
  });
  expect(action('pbl-run-tests')).toBeFalsy();
  expect(action('pbl-companion-continue')?.disabled).toBe(false);
  await publish({
    ...view,
    revision: 4,
    busy: false,
    testedVersion: 'changed',
    actions: ['edit', 'chat', 'evaluate'],
  });
  expect(action('pbl-companion-continue')).toBeFalsy();
  expect(action('pbl-run-tests')?.getAttribute('aria-label')).toBe('pblV3.testResult.retest');
  await act(async () => mocks.dirty(true));
  expect(action('pbl-run-tests')).toBeFalsy();
  await act(async () => mocks.dirty(false));
  await act(async () => action('pbl-run-tests')!.click());
  expect(commands.map(({ type }) => type)).toEqual(['evaluate', 'evaluate']);
  expect(compact()).toBeTruthy();
});

it('keeps the coder build out of student test controls until a recovery action is available', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    busy: true,
    actions: [],
    evaluation: { id: 'coder-build', purpose: 'compile', state: 'running', stdout: '', stderr: '' },
  });
  await mount(view);
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  expect(button('pbl-companion')).toBeTruthy();
  expect(button('pbl-run-tests')).toBeNull();
  await act(async () => button('pbl-companion-avatar')!.click());
  expect(button('pbl-test-summary')).toBeNull();
  await act(async () => button('pbl-assistant-close')!.click());
  await publish({
    ...view,
    revision: 2,
    busy: false,
    evaluation: { ...view.evaluation!, state: 'unavailable' },
  });
  expect(button('pbl-run-tests')?.ariaLabel).toBe('pblV3.testResult.retryCollect');
  await act(async () => button('pbl-run-tests')!.click());
  expect(commands).toEqual([
    expect.objectContaining({ type: 'collect', evaluationId: 'coder-build' }),
  ]);
});

it.each(['repair', 'retry'] as const)(
  'shows the partial test result before the learner chooses %s',
  async (type) => {
    mocks.renderCompanion = true;
    const view = fourStageStudy(2, {
      explainBoard: { whiteboard: null, lastSeq: null },
      actions: ['edit', 'chat'],
      testedVersion: 'current',
      repairAction: { type, evaluationId: 'failed' },
    });
    view.state.collected.first.tests = {
      id: 'failed',
      status: 'failed',
      evaluator: 'sandbox-command',
      milestoneId: 'first',
      stageIndex: 2,
      revision: { id: 'files', provider: 'sandbox', createdAt: '' },
      decisionRecordIds: [],
      startedAt: '',
      completedAt: '',
      publicDiagnostics: {
        kind: 'assertion',
        summary: 'Some checks failed.',
        reportGenerated: true,
        caseResults: Array.from({ length: 7 }, (_, index) => ({
          id: String(index),
          label: `Check ${index + 1}`,
          passed: index < 5,
        })),
      },
    };
    await mount(view);
    const companion = container.querySelector('[data-testid="pbl-companion"]')!;
    const result = companion.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion-test-result"]',
    )!;
    expect(result.textContent).toContain('5/7 passed');
    expect(result.dataset.tone).toBe('danger');
    expect(result.title).toContain('pblV3.testResult.failed');
    expect(!!companion.querySelector('[data-testid="pbl-companion-recovery"]')).toBe(
      type === 'retry',
    );
    expect(companion.querySelector('[data-testid="pbl-run-tests"]')).toBeNull();
    await act(async () => result.click());
    expect(container.querySelector('[data-testid="pbl-test-summary"]')?.textContent).toContain(
      '5/7 passed',
    );
    expect(container.querySelector('[data-testid="pbl-test-details"]')?.textContent).toContain(
      'Check 7',
    );
    expect(commands).toEqual([]);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-test-repair"]')!.click(),
    );
    expect(commands).toEqual([expect.objectContaining({ type, evaluationId: 'failed' })]);

    // Even if a view carries the old receipt during a version change, it cannot label the new code.
    await publish({
      ...view,
      revision: 2,
      testedVersion: 'changed',
      repairAction: undefined,
      actions: ['edit', 'chat', 'evaluate'],
    });
    expect(
      container.querySelector('[data-testid="pbl-test-summary"]')?.getAttribute('data-state'),
    ).toBe('changed');
    expect(
      container.querySelector('[data-testid="pbl-test-details"]')?.getAttribute('data-state'),
    ).toBe('changed');
    expect(container.textContent).not.toContain('5/7 passed');
  },
);

it('retires the planner caption as soon as the compact avatar changes to the coder', async () => {
  mocks.renderCompanion = true;
  const { planner } = discussionToPlanner();
  const ready: LearningView = {
    ...planner,
    planApprovalHash: 'approved-version',
    needsOpening: false,
    actions: ['chat', 'next'],
  };
  await mount(ready);
  const caption = () => container.querySelector('.pbl-compact-status')?.textContent;
  expect(caption()).toContain('pblV3.compactActivity.planReady');
  const coder = fourStageStudy(2, {
    id: ready.id,
    revision: ready.revision + 1,
    explainBoard: ready.explainBoard,
    busy: true,
    actions: ['edit'],
    roleRun: { status: 'queued', failure: null, canRetry: false },
  });
  await publish(coder);
  expect(caption()).toContain('pblV3.compactActivity.preparing');
  expect(caption()).not.toContain('pblV3.compactActivity.planReady');
});

it('shows the current test run inside the closed drawer trigger before the result arrives', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'edit', 'evaluate'] });
  const status = () =>
    container.querySelector('[data-pbl-tour="task-trigger"] [data-testid="pbl-test-summary"]');
  await mount(view);
  expect(status()?.getAttribute('data-state')).toBe('idle');
  await publish({
    ...view,
    actions: ['chat'],
    revision: 2,
    evaluation: {
      id: 'test-in-flight',
      state: 'running',
      stdout: '',
      stderr: '',
    },
  });
  expect(status()?.getAttribute('data-state')).toBe('running');
  expect(container.querySelector('[data-testid="pbl-test-details"]')).toBeNull();
  expect(commands).toEqual([]);
});

it('recovers the existing test result from the compact avatar without starting another test', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    actions: ['edit', 'chat'],
    evaluation: { id: 'formal-1', state: 'running', stdout: '', stderr: '' },
  });
  await mount(view);
  const run = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion"] [data-testid="pbl-run-tests"]',
    )!;
  expect(run().disabled).toBe(true);
  expect(run().getAttribute('aria-label')).toBe('pblV3.testResult.running');
  await publish({
    ...view,
    revision: 2,
    evaluation: { ...view.evaluation!, state: 'unavailable' },
  });
  expect(run().disabled).toBe(false);
  expect(run().getAttribute('aria-label')).toBe('pblV3.testResult.retryCollect');
  await act(async () => run().click());
  expect(commands).toEqual([
    expect.objectContaining({ type: 'collect', evaluationId: 'formal-1' }),
  ]);
});

it('retries a failed collection only once per click and still collects the next completed run', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    actions: ['edit', 'chat'],
    evaluation: { id: 'formal-1', state: 'exited', stdout: '', stderr: '' },
  });
  await mount(view, 'COLLECT_UNAVAILABLE', undefined, 'collect');
  const retry = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion"] [data-testid="pbl-run-tests"]',
    )!;
  const attempts = () => commands.map(({ type, evaluationId }) => [type, evaluationId]);
  expect(attempts()).toEqual([['collect', 'formal-1']]);
  expect(retry().getAttribute('aria-label')).toBe('pblV3.testResult.retryCollect');
  await act(async () => retry().click());
  expect(attempts()).toEqual([
    ['collect', 'formal-1'],
    ['collect', 'formal-1'],
  ]);
  expect(retry().disabled).toBe(false);
  view.evaluation = { ...view.evaluation!, id: 'formal-2' };
  await publish({ ...view, revision: 2 });
  expect(attempts()).toEqual([
    ['collect', 'formal-1'],
    ['collect', 'formal-1'],
    ['collect', 'formal-2'],
  ]);
});

it('freezes the displayed Markdown on each stop and keeps the same bubble while resuming', async () => {
  mocks.renderCompanion = true;
  mocks.renderTranscript = true;
  const turn = { sessionId: 'pbl-role-plan', inputSeq: 7 };
  const id = turn.sessionId + ':turn-8';
  const prefix = 'Inspect this.';
  const more = ' Try the next item.';
  const cursor = { replyId: id, partId: 'body', offset: prefix.length };
  const entry = {
    id,
    inputId: 7,
    speaker: 'planner' as const,
    currentStage: true as const,
    status: 'running' as const,
    parts: [{ kind: 'text' as const, id: 'body', text: prefix }],
  };
  const view = fourStageStudy(1, {
    role: 'planner',
    busy: true,
    actions: ['chat'],
    activeTeachingTurn: turn,
    roleRun: { status: 'running', canRetry: false, failure: null },
    explainBoard: { whiteboard: null, lastSeq: null },
    conversation: [entry],
  });
  const heldCancel = Promise.withResolvers<void>();
  await mount(view, undefined, heldCancel.promise, 'cancel');
  const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector)!;
  await act(async () => button('[data-testid="pbl-companion-avatar"]').click());
  const row = container.querySelector(`[data-turn-id="${id}"]`)!;
  const prose = () => row.querySelector('.pbl-teaching-prose')?.textContent;
  await act(async () => mocks.told({ id, part: 0, said: 0, cursor: { ...cursor, offset: 3 } }));
  expect(prose()).toBe(prefix);
  await act(async () => button('[data-stop]').click());
  await act(async () => mocks.told(null));
  const buffered = { ...entry, parts: [{ ...entry.parts[0], text: prefix + more }] };
  await publish({ ...view, revision: 2, conversation: [buffered] });
  expect(prose()).toBe(prefix);
  expect(commands[0]).toMatchObject({ type: 'cancel', expectedTurn: turn, displayCursor: cursor });

  const paused: LearningView = {
    ...view,
    revision: 3,
    busy: false,
    activeTeachingTurn: undefined,
    roleRun: {
      status: 'cancelled',
      failure: null,
      canRetry: true,
      pausedByLearner: true,
      pausedTurn: turn,
    },
    conversation: [
      { ...buffered, status: 'cancelled', pausedByLearner: true, displayCursor: cursor },
    ],
  };
  await publish(paused);
  await act(async () => heldCancel.resolve());
  expect(prose()).toBe(prefix);
  const heldRetry = Promise.withResolvers<void>();
  let snapshot = paused;
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return Response.json(snapshot);
    const { command } = JSON.parse(String(init.body));
    commands.push(command);
    if (command.type === 'retry') await heldRetry.promise;
    return Response.json({ view: snapshot });
  });
  await act(async () => button('[data-resume-reply]').click());
  expect(container.querySelectorAll('[data-testid="pbl-agent-turn"]')).toHaveLength(1);
  expect(container.querySelector(`[data-turn-id="${id}"]`)).toBe(row);
  const retryCommandId = commands[1].id;
  const resumed = { ...buffered, displayCursor: cursor, retryCommandId, continuationStart: 1 };
  const nextTurn = { ...turn, inputSeq: 15 };
  snapshot = { ...view, revision: 4, conversation: [resumed], activeTeachingTurn: nextTurn };
  await publish(snapshot);
  await act(async () => heldRetry.resolve());
  expect(container.querySelector(`[data-turn-id="${id}"]`)).toBe(row);
  expect(prose()).toBe(prefix + more);
  // Neither the previous attempt's playhead nor the resumed voice can rewind the transcript.
  await act(async () => mocks.told({ id, part: 0, said: 0, cursor: { ...cursor, offset: 0 } }));
  expect(prose()).toBe(prefix + more);
  const advanced = { ...cursor, offset: prefix.length + 4 };
  await act(async () => mocks.told({ id, part: 0, said: 0, cursor: advanced, retryCommandId }));
  expect(prose()).toBe(prefix + more);
  await act(async () => button('[data-stop]').click());
  expect(commands[2]).toMatchObject({
    type: 'cancel',
    expectedTurn: nextTurn,
    displayCursor: { ...cursor, offset: (prefix + more).length },
  });
});

it.each([true, false])(
  'keeps a completed continuation readable with a narration board=%s',
  async (board) => {
    mocks.renderCompanion = board;
    mocks.renderTranscript = true;
    const turn = { sessionId: 'pbl-role-mentor', inputSeq: 2 };
    const id = turn.sessionId + ':turn-3';
    const cursor = { replyId: id, partId: 'body', offset: 5 };
    const entry = {
      id,
      inputId: 2,
      speaker: 'mentor' as const,
      currentStage: true as const,
      displayCursor: cursor,
      parts: [{ kind: 'text' as const, id: 'body', text: 'Ready to review.' }],
    };
    const view = fourStageStudy(3, {
      role: 'mentor',
      actions: ['chat'],
      roleRun: {
        status: 'cancelled',
        canRetry: true,
        failure: null,
        pausedByLearner: true,
        pausedTurn: turn,
      },
      explainBoard: board ? { whiteboard: null, lastSeq: null } : undefined,
      conversation: [{ ...entry, status: 'cancelled', pausedByLearner: true }],
    });
    await mount(view);
    if (board)
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
      );
    const text = () => container.querySelector('.pbl-teaching-prose')?.textContent;
    expect(text()).toBe('Ready');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-resume-reply]')!.click(),
    );
    const retryCommandId = commands[0].id;
    const completed = {
      ...entry,
      status: 'succeeded' as const,
      retryCommandId,
      continuationStart: 1,
    };
    await publish({ ...view, revision: 2, conversation: [completed], roleRun: null });
    expect(text()).toBe('Ready to review.');
    if (board) {
      await act(async () =>
        mocks.told({ id, retryCommandId, part: 0, said: 0, cursor: { ...cursor, offset: 8 } }),
      );
      expect(text()).toBe('Ready to review.');
      await act(async () => mocks.told(null));
    }
    expect(text()).toBe('Ready to review.');
  },
);

it.each(['network loss', 'turn conflict'])(
  'reconciles the visible stop boundary after %s',
  async (outcome) => {
    mocks.renderCompanion = true;
    mocks.renderTranscript = true;
    const turn = { sessionId: 'pbl-role-coder', inputSeq: 4 };
    const id = turn.sessionId + ':turn-5';
    const prefix = 'Known.';
    const entry = {
      id,
      speaker: 'coder' as const,
      inputId: 4,
      currentStage: true as const,
      status: 'running' as const,
      parts: [{ kind: 'text' as const, id: 'body', text: prefix }],
    };
    const view = fourStageStudy(2, {
      busy: true,
      activeTeachingTurn: turn,
      roleRun: { status: 'running', failure: null, canRetry: false },
      explainBoard: { whiteboard: null, lastSeq: null },
      conversation: [entry],
    });
    await mount(view);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
    );
    const cursor = { replyId: id, partId: 'body', offset: 3 };
    await act(async () => mocks.told({ id, cursor, part: 0, said: 0 }));
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      if (outcome === 'network loss') throw new TypeError('Connection lost');
      if (!init?.body) return Response.json(view);
      return Response.json(
        { error: { code: 'SANDBOX_CONFLICT', message: 'The turn changed.' } },
        { status: 409 },
      );
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-stop]')!.click());
    await act(async () => mocks.told(null));
    const buffered = { ...entry, parts: [{ ...entry.parts[0], text: prefix + ' Arrived later.' }] };
    const later = { ...view, revision: 2, conversation: [buffered] };
    await publish(later);
    const prose = () => container.querySelector('.pbl-teaching-prose')?.textContent;
    expect(prose()).toBe(outcome === 'network loss' ? prefix : buffered.parts[0].text);
    // A subsequent attempt can answer the same input in the same bubble.
    await publish({ ...later, revision: 3, activeTeachingTurn: { ...turn, inputSeq: 12 } });
    expect(prose()).toBe(buffered.parts[0].text);
  },
);

it.each([true, false])(
  'reserves the existing failed bubble only with a recoverable answer=%s',
  async (recoverable) => {
    mocks.renderCompanion = true;
    mocks.renderTranscript = true;
    const entry = {
      id: 'pbl-role-planner:turn-6',
      inputId: 3,
      currentStage: true as const,
      speaker: 'planner' as const,
      status: 'failed' as const,
      parts: recoverable ? [{ kind: 'text' as const, id: 'partial', text: 'First compare.' }] : [],
    };
    const view = fourStageStudy(1, {
      role: 'planner',
      roleRun: { status: 'failed', failure: 'timeout', canRetry: true },
      explainBoard: { whiteboard: null, lastSeq: null },
      conversation: [entry],
    });
    const held = Promise.withResolvers<void>();
    await mount(view, undefined, held.promise, 'retry');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
    );
    const row = container.querySelector(`[data-turn-id="${entry.id}"]`)!;
    expect(row.textContent).toContain('pblV3.run.unavailable');
    const action = container.querySelector<HTMLButtonElement>('.pbl-recovery-notice button')!;
    await act(async () => action.click());
    expect(commands[0]?.type).toBe('retry');
    expect(container.querySelector('[data-turn-id="queued"]') !== null).toBe(!recoverable);
    expect(container.querySelector(`[data-turn-id="${entry.id}"]`)).toBe(row);
    await act(async () => held.resolve());
  },
);

it.each(['muted text', 'thinking only'])(
  'releases a completed continuation without audio (%s)',
  async (kind) => {
    mocks.renderCompanion = true;
    mocks.renderTranscript = true;
    mocks.useRealNarration = true;
    mocks.voiceEnded = true;
    const sessionId = 'pbl-role-plan';
    const id = sessionId + ':turn-5';
    const first = { kind: 'text' as const, id: 'lead', text: 'Consider this.' };
    const cursor = { replyId: id, partId: first.id, offset: first.text.length };
    const reply = {
      id,
      inputId: 3,
      speaker: 'planner' as const,
      currentStage: true as const,
      displayCursor: cursor,
    };
    const paused = fourStageStudy(1, {
      role: 'planner',
      actions: ['chat'],
      explainBoard: { whiteboard: null, lastSeq: null },
      roleRun: {
        status: 'cancelled',
        canRetry: true,
        failure: null,
        pausedByLearner: true,
        pausedTurn: { sessionId, inputSeq: 4 },
      },
      conversation: [{ ...reply, status: 'cancelled', pausedByLearner: true, parts: [first] }],
    });
    await mount(paused);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
    );
    vi.useFakeTimers();
    try {
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-resume-reply]')!.click(),
      );
      const part =
        kind === 'muted text'
          ? { kind: 'text' as const, id: 'ending', text: 'The next step.' }
          : { kind: 'thinking' as const, id: 'thinking', text: 'Check a possibility.' };
      await publish({
        ...paused,
        revision: 2,
        roleRun: null,
        conversation: [
          {
            ...reply,
            parts: [first, part],
            status: 'succeeded',
            retryCommandId: commands[0].id,
            continuationStart: 1,
          },
        ],
      });
      for (let i = 0; i < 8; i++) await act(async () => vi.advanceTimersByTime(500));
      const row = container.querySelector(`[data-turn-id="${id}"]`)!;
      expect(row.textContent).toContain(first.text);
      expect(row.textContent).toContain(part.text);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('stops at the displayed replacement reply while the previous worker is still audible', async () => {
  mocks.renderCompanion = true;
  mocks.renderTranscript = true;
  const sessionId = 'pbl-role-plan';
  const first = {
    id: sessionId + ':turn-5',
    inputId: 4,
    speaker: 'planner' as const,
    currentStage: true as const,
    status: 'succeeded' as const,
    parts: [{ kind: 'text' as const, id: 'first', text: 'An earlier sentence.' }],
  };
  const next = {
    ...first,
    id: sessionId + ':turn-11',
    status: 'running' as const,
    parts: [{ kind: 'text' as const, id: 'next', text: 'Already on screen.' }],
  };
  const turn = { sessionId, inputSeq: 4 };
  const view = fourStageStudy(1, {
    role: 'planner',
    busy: true,
    activeTeachingTurn: turn,
    explainBoard: { whiteboard: null, lastSeq: null },
    conversation: [first, next],
  });
  await mount(view);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
  );
  await act(async () => mocks.told({ id: first.id, part: 0, said: 0.5 }));
  expect(container.textContent).toContain(next.parts[0].text);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-stop]')!.click());
  expect(commands[0]).toMatchObject({
    type: 'cancel',
    expectedTurn: turn,
    displayCursor: {
      replyId: next.id,
      partId: next.parts[0].id,
      offset: next.parts[0].text.length,
    },
  });
});

it.each([0, 1, 2, 3])('discards a pending continuation when leaving stage %i', async (index) => {
  mocks.renderCompanion = true;
  mocks.renderTranscript = true;
  const sessionId = 'pbl-role-source';
  const id = sessionId + ':turn-4';
  const role = (['discussion', 'planner', 'coder', 'mentor'] as const)[index];
  const part = { kind: 'text' as const, id: 'source', text: 'Start. Still buffered.' };
  const cursor = { replyId: id, partId: part.id, offset: 6 };
  const reply = {
    id,
    speaker: role,
    inputId: 3,
    currentStage: true as const,
    displayCursor: cursor,
    parts: [part],
  };
  const view = fourStageStudy(index, {
    role,
    actions: ['chat'],
    explainBoard: { whiteboard: null, lastSeq: null },
    roleRun: {
      status: 'cancelled',
      canRetry: true,
      failure: null,
      pausedByLearner: true,
      pausedTurn: { sessionId, inputSeq: 3 },
    },
    conversation: [{ ...reply, status: 'cancelled', pausedByLearner: true }],
  });
  await mount(view);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
  );
  await act(async () => container.querySelector<HTMLButtonElement>('[data-resume-reply]')!.click());
  const retryCommandId = commands[0].id;
  const next = fourStageStudy((index + 1) % 4, {
    id: view.id,
    revision: 2,
    role: 'mentor',
    explainBoard: view.explainBoard,
    conversation: [],
    actions: ['chat'],
  });
  await publish(next);
  await act(async () => mocks.told({ id, retryCommandId, part: 0, said: 0, cursor }));
  await publish({
    ...view,
    revision: 3,
    roleRun: null,
    conversation: [
      {
        ...reply,
        status: 'succeeded',
        continuationStart: 1,
        retryCommandId,
      },
    ],
  });
  expect(container.querySelector('.pbl-teaching-prose')?.textContent).toBe(part.text);
});

async function streamContinuedReply(chat: boolean, withVoice: boolean) {
  mocks.renderCompanion = true;
  mocks.renderTranscript = true;
  mocks.useRealNarration = true;
  const lead = { kind: 'text' as const, id: 'lead', text: 'First compare.' };
  const ending = { kind: 'text' as const, id: 'ending', text: 'Now look' };
  const id = 'planner:turn-8';
  const entry = {
    id,
    speaker: 'planner' as const,
    currentStage: true as const,
    inputId: 3,
    retryCommandId: 'accepted-continue',
    continuationStart: 1,
    displayCursor: { replyId: id, partId: lead.id, offset: lead.text.length },
    parts: [lead, ending],
  };
  const busy = fourStageStudy(1, {
    role: 'planner',
    busy: true,
    activeTeachingTurn: { sessionId: 'planner', inputSeq: 8 },
    roleRun: { status: 'running', failure: null, canRetry: false },
    actions: ['chat'],
    explainBoard: { whiteboard: null, lastSeq: null },
    conversation: [{ ...entry, status: 'running' }],
  });
  await mount(busy);
  const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector);
  const clickLayout = (testId: string) =>
    act(async () => button(`[data-testid="${testId}"]`)!.click());
  await clickLayout('pbl-companion-avatar');
  const prose = () =>
    [...container.querySelectorAll(`[data-turn-id="${id}"] .pbl-teaching-prose`)]
      .map((node) => node.textContent)
      .join('');
  expect(button('[data-stop]')?.disabled).toBe(false);
  expect(prose()).toBe(lead.text + ending.text);
  if (withVoice) {
    await act(async () => mocks.audio('planner', 'playing'));
    await act(async () => button('.pbl-orbit-play[aria-label="pblV3.assistant.pause"]')!.click());
    expect(button('[data-stop]')?.disabled).toBe(false);
  }
  const stillRunning = { ...ending, text: ending.text + ' at both results.' };
  await publish({
    ...busy,
    revision: 2,
    conversation: [{ ...entry, status: 'running', parts: [lead, stillRunning] }],
  });
  expect(prose()).toBe(lead.text + stillRunning.text);
  if (withVoice)
    await act(async () => button('.pbl-orbit-play[aria-label="pblV3.assistant.resume"]')!.click());
  const finished = { ...ending, text: stillRunning.text + ' Choose the next step.' };
  const completed: LearningView = {
    ...busy,
    revision: 3,
    busy: false,
    activeTeachingTurn: undefined,
    roleRun: null,
    actions: chat ? ['chat'] : [],
    conversation: [{ ...entry, status: 'succeeded', parts: [lead, finished] }],
  };
  await publish(completed);
  const fullText = lead.text + finished.text;
  expect(prose()).toBe(fullText);
  await publish({ ...completed, revision: 4, files: ['example.txt'] });
  expect(prose()).toBe(fullText);
  return { button, clickLayout, prose, fullText };
}

it('shows each snapshot immediately and returns to Send on silent completion', async () => {
  vi.useFakeTimers();
  const muted = useSettingsStore.getState().ttsMuted;
  try {
    useSettingsStore.getState().setTTSMuted(true);
    mocks.voiceEnded = true;
    const { button, prose, fullText } = await streamContinuedReply(true, false);
    expect(button('[data-stop], [data-resume-reply], .pbl-orbit-play')).toBeNull();
    expect(button('[aria-label="pblV3.send"]')?.disabled).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(prose()).toBe(fullText);
    expect(button('.pbl-orbit-play')).toBeNull();
    expect(commands).toEqual([]);
  } finally {
    await act(async () => useSettingsStore.getState().setTTSMuted(muted));
    vi.useRealTimers();
  }
});

it.each([true, false])(
  'keeps the whole reply readable while pausing audio across layouts with chat allowed=%s',
  async (chat) => {
    vi.useFakeTimers();
    try {
      const { button, clickLayout, prose, fullText } = await streamContinuedReply(chat, true);
      const sendButton = () => button('[aria-label="pblV3.send"]');
      const header = () => button('.pbl-orbit-play');
      const compact = () => button('[data-testid="pbl-companion-playback"]');
      expect(sendButton()?.disabled).toBe(chat ? true : undefined);
      expect(header()?.getAttribute('aria-label')).toBe('pblV3.assistant.pause');
      await act(async () => header()!.click());
      await act(async () => vi.advanceTimersByTimeAsync(800));
      expect(prose()).toBe(fullText);
      expect(sendButton()?.disabled).toBe(chat ? true : undefined);
      await clickLayout('pbl-assistant-close');
      expect(compact()?.getAttribute('aria-label')).toBe('pblV3.assistant.resume');
      expect(compact()?.closest('[inert]')).toBeNull();
      expect(sendButton()?.disabled).toBe(chat ? true : undefined);
      await act(async () => compact()!.click());
      await clickLayout('pbl-companion-avatar');
      await clickLayout('pbl-assistant-dock');
      expect(prose()).toBe(fullText);
      expect(header()?.getAttribute('aria-label')).toBe('pblV3.assistant.pause');
      await act(async () => header()!.click());
      expect(commands).toEqual([]);

      const field = container.querySelector<HTMLTextAreaElement>(
        '[data-testid="pbl-learner-composer"] textarea',
      );
      if (chat) expect(field?.disabled).toBe(false);
      if (field) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
            field,
            'Can I try a different example?',
          );
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const send = button('[aria-label="pblV3.send"]');
        if (chat) expect(send?.disabled).toBe(false);
        else expect(!send || send.disabled).toBe(true);
        await act(async () => {
          field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
      }
      expect(commands.map(({ type }) => type)).toEqual(chat ? ['chat'] : []);
    } finally {
      vi.useRealTimers();
    }
  },
);
